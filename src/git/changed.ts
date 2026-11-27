import { execFile } from "node:child_process";
import { lstat, readFile } from "node:fs/promises";
import { isAbsolute, posix, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type { ChangedFilesMap, LineRange } from "../types.js";

const execFileAsync = promisify(execFile);
const diffArgs = [
  "-c", "core.quotePath=true", "diff", "--patch", "--unified=0", "--inter-hunk-context=0",
  "--relative", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--ignore-submodules=all",
  "--src-prefix=a/", "--dst-prefix=b/",
];
const quotedControls: Record<string, string> = {
  a: "\x07", b: "\b", t: "\t", n: "\n", v: "\v", f: "\f", r: "\r",
};

interface Hunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
}

interface FilePatch {
  added: boolean;
  deleted: boolean;
  hunks: Hunk[];
}

export class GitError extends Error {
  override name = "GitError";
}

async function git(root: string, args: string[], allowMissingHead = false): Promise<string> {
  try {
    const { stdout } = await execFileAsync("git", args, {
      cwd: root,
      env: { ...process.env, GIT_DIFF_OPTS: undefined },
      maxBuffer: Infinity,
    });
    return stdout;
  } catch (error) {
    if (allowMissingHead && error instanceof Error && "code" in error && error.code === 1) {
      return "";
    }
    const detail = error instanceof Error ? error.message.trim() : String(error);
    throw new GitError(detail, { cause: error });
  }
}

function diffPath(header: string, root?: string): string | undefined {
  let path = header.split("\t", 1)[0];
  if (path === "/dev/null") return undefined;
  if (path.startsWith('"')) {
    // Git quotes non-ASCII bytes individually with octal escapes.
    path = path.slice(1, -1).replace(/(?:\\[0-7]{3})+|\\(.)/g, (match, escape?: string) => {
      if (escape !== undefined) return quotedControls[escape] ?? escape;
      const bytes = match.slice(1).split("\\").map((octal) => parseInt(octal, 8));
      return Buffer.from(bytes).toString("utf8");
    });
  }
  path = path.replace(/^[ab]\//, "");
  return root !== undefined && isAbsolute(path)
    ? relative(root, path).split(sep).join("/")
    : posix.normalize(path);
}

function parsePatch(diffOutput: string, root?: string): Map<string, FilePatch> {
  const files = new Map<string, FilePatch>();
  let oldPath: string | undefined;
  let patch: FilePatch | undefined;
  let regularFile = true;

  for (const line of diffOutput.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      oldPath = undefined;
      patch = undefined;
      regularFile = true;
    } else if (line.startsWith("diff --cc ") || line.startsWith("diff --combined ")) {
      throw new GitError("Combined Git diffs do not provide a single set of old lines");
    } else if (!patch && /^(?:new file mode |new mode |index \S+ )(?:120000|160000)$/.test(line)) {
      regularFile = false;
    } else if (!patch && line.startsWith("--- ")) {
      oldPath = diffPath(line.slice(4), root);
    } else if (!patch && line.startsWith("+++ ")) {
      const newPath = diffPath(line.slice(4), root);
      const path = newPath ?? oldPath;
      if (path === undefined) continue;

      patch = { added: oldPath === undefined, deleted: newPath === undefined || !regularFile, hunks: [] };
      files.set(path, patch);
    } else if (patch && line.startsWith("@@ ")) {
      const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (!match) throw new GitError(`Invalid Git hunk header: ${line}`);
      patch.hunks.push({
        oldStart: Number(match[1]),
        oldCount: Number(match[2] ?? 1),
        newStart: Number(match[3]),
        newCount: Number(match[4] ?? 1),
      });
    }
  }
  return files;
}

function newRanges(patch: FilePatch): LineRange[] {
  if (patch.deleted) return [];
  return patch.hunks.flatMap(({ newStart, newCount }) => newCount === 0
    ? []
    : [{ startLine: newStart, endLine: newStart + newCount - 1 }]);
}

export function parseUnifiedZeroDiff(diffOutput: string, root?: string): ChangedFilesMap {
  const changed: ChangedFilesMap = new Map();
  for (const [path, patch] of parsePatch(diffOutput, root)) {
    const ranges = newRanges(patch);
    if (ranges.length > 0) changed.set(path, ranges);
  }
  return changed;
}

function parseLocalDiff(diffOutput: string, root: string, committed: ChangedFilesMap): Map<string, FilePatch> {
  // Git separates its NUL-delimited numstat records from the patch with an extra NUL.
  const patchStart = diffOutput.indexOf("\0\0");
  if (patchStart === -1) return parsePatch(diffOutput, root);

  for (const entry of diffOutput.slice(0, patchStart).split("\0")) {
    if (entry.startsWith("-\t-\t")) committed.delete(posix.normalize(entry.slice(4)));
  }
  return parsePatch(diffOutput.slice(patchStart + 2), root);
}

function projectRanges(ranges: readonly LineRange[], local: FilePatch): LineRange[] {
  if (local.deleted || local.added) return [];

  const projected: LineRange[] = [];
  let rangeIndex = 0;
  let firstUnchangedLine = 1;
  let offset = 0;

  function copyUnchangedThrough(lastUnchangedLine: number): void {
    while (rangeIndex < ranges.length) {
      const range = ranges[rangeIndex];
      const start = Math.max(range.startLine, firstUnchangedLine);
      if (start > lastUnchangedLine) break;
      if (start <= range.endLine) {
        projected.push({
          startLine: start + offset,
          endLine: Math.min(range.endLine, lastUnchangedLine) + offset,
        });
      }
      if (range.endLine > lastUnchangedLine) break;
      rangeIndex++;
    }
  }

  for (const { oldStart, oldCount, newCount } of local.hunks) {
    // An empty old span inserts after oldStart. Other hunks replace from oldStart.
    const firstEditedLine = oldCount === 0 ? oldStart + 1 : oldStart;
    copyUnchangedThrough(firstEditedLine - 1);
    firstUnchangedLine = firstEditedLine + oldCount;
    offset += newCount - oldCount;
  }
  copyUnchangedThrough(Infinity);
  return projected;
}

function mergeRanges(ranges: LineRange[]): LineRange[] {
  const merged: LineRange[] = [];
  for (const range of ranges.sort((a, b) => a.startLine - b.startLine)) {
    const previous = merged.at(-1);
    if (previous && range.startLine <= previous.endLine + 1) {
      previous.endLine = Math.max(previous.endLine, range.endLine);
    } else {
      merged.push({ ...range });
    }
  }
  return merged;
}

async function readSource(root: string, name: string): Promise<string | undefined> {
  const path = resolve(root, name);
  try {
    if ((await lstat(path)).isFile()) return await readFile(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")) {
      return undefined;
    }
    throw new GitError(`Could not read ${path}`, { cause: error });
  }
  return undefined;
}

function sourceRanges(contents: string, ranges: LineRange[]): LineRange[] {
  if (!/\r(?!\n)|[\u2028\u2029]/.test(contents)) return ranges;

  // Git counts LF-delimited lines. TypeScript also recognizes lone CR and Unicode separators.
  const gitLines: LineRange[] = [];
  let startLine = 1;
  let endLine = 1;
  for (const line of contents.matchAll(/\r\n|[\r\n\u2028\u2029]/g)) {
    if (line[0].endsWith("\n")) {
      gitLines.push({ startLine, endLine });
      startLine = endLine + 1;
    }
    endLine++;
  }
  if (!contents.endsWith("\n")) {
    gitLines.push({ startLine, endLine: /[\r\u2028\u2029]$/.test(contents) ? endLine - 1 : endLine });
  }

  return ranges.map(range => ({
    startLine: gitLines[range.startLine - 1]?.startLine ?? range.startLine,
    endLine: gitLines[range.endLine - 1]?.endLine ?? range.endLine,
  }));
}

export async function getChangedFiles(root: string, ref?: string): Promise<ChangedFilesMap> {
  if ((await git(root, ["rev-parse", "--is-inside-work-tree"])).trim() !== "true") {
    throw new GitError(`Not a Git working tree: ${root}`);
  }

  const head = (await git(root, ["rev-parse", "--verify", "--quiet", "HEAD"], true)).trim();
  if (!head) {
    await git(root, ["symbolic-ref", "--quiet", "HEAD"]);
    if (ref !== undefined) throw new GitError("Cannot compare a ref before the first commit");
  }
  const base = ref === undefined ? undefined
    : (await git(root, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`])).trim();

  const [localDiff, branchDiff, wholeFiles, unmerged] = await Promise.all([
    head ? git(root, [...diffArgs, "--numstat", "-z", head, "--"]) : "",
    base ? git(root, [...diffArgs, `${base}...${head}`, "--"]) : "",
    git(root, ["ls-files", "-z", "--others", "--exclude-standard", ...(head ? [] : ["--cached"]), "--"]),
    git(root, ["ls-files", "-z", "--unmerged", "--"]),
  ]);
  if (unmerged) throw new GitError("Cannot detect changed ranges with unresolved Git index conflicts");

  const changed = parseUnifiedZeroDiff(branchDiff, root);
  const local = parseLocalDiff(localDiff, root, changed);
  for (const [path, patch] of local) {
    const ranges = mergeRanges([...projectRanges(changed.get(path) ?? [], patch), ...newRanges(patch)]);
    if (ranges.length > 0) changed.set(path, ranges);
    else changed.delete(path);
  }
  for (const [path, ranges] of changed) {
    const contents = await readSource(root, path);
    if (contents === undefined) changed.delete(path);
    else changed.set(path, sourceRanges(contents, ranges));
  }
  for (const path of wholeFiles.split("\0")) {
    if (!path) continue;
    const contents = await readSource(root, path);
    if (!contents) continue;
    const breaks = contents.match(/\r\n|[\r\n\u2028\u2029]/g)?.length ?? 0;
    const lines = breaks + (/[\r\n\u2028\u2029]$/.test(contents) ? 0 : 1);
    changed.set(posix.normalize(path), [{ startLine: 1, endLine: lines }]);
  }
  return changed;
}

export function unitOverlapsChangedRanges(
  unit: { line: number; endLine: number },
  ranges: readonly LineRange[] | undefined,
): boolean {
  return ranges?.some(({ startLine, endLine }) => unit.line <= endLine && unit.endLine >= startLine) ?? false;
}
