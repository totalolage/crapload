import { lstat, readdir } from "node:fs/promises";
import { isAbsolute, posix, relative, resolve, sep } from "node:path";
import type { ChangedFilesMap, ResolvedConfig } from "../types.js";

function expandBraces(pattern: string): string[] {
  const group = /\{([^{}]*,[^{}]*)\}/.exec(pattern);
  if (group === null) return [pattern];

  const before = pattern.slice(0, group.index);
  const after = pattern.slice(group.index + group[0].length);
  return group[1].split(",").flatMap((part) => expandBraces(before + part + after));
}

function segmentExpression(segment: string): string {
  return segment.replace(
    /\\(.)|\*+|\?|\[([!^]?)(\][^\]]*|[^\]]+)\]|[\\^$.+()[\]{}|]/gs,
    (token, escaped: string | undefined, negation: string | undefined, range: string | undefined) => {
      if (escaped !== undefined) return escaped.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
      if (token.startsWith("*")) return "[^/]*";
      if (token === "?") return "[^/]";
      if (range !== undefined) return `(?!/)[${negation ? "^" : ""}${range.replace(/[\\^[\]]/g, "\\$&")}]`;
      return `\\${token}`;
    },
  );
}

// Compile once for discovery on both runtimes. A standalone ** can consume
// zero directories, including when it terminates an excluded directory glob.
function compileGlob(pattern: string): RegExp {
  const segments = pattern.split("/").filter((part, index, all) => part !== "**" || all[index + 1] !== "**");
  const expression = segments.map((part, index) => {
    const separator = index > 0 && segments[index - 1] !== "**" ? "/" : "";
    if (part !== "**") return separator + segmentExpression(part);
    if (index < segments.length - 1) return separator + "(?:[^/]+/)*";
    return index === 0 ? ".*" : "(?:/.*)?";
  }).join("");
  return new RegExp(`^${expression}(?!.)`, "s");
}

function compileGlobs(patterns: readonly string[]): RegExp[] {
  return patterns.flatMap((pattern) => expandBraces(pattern.replace(/^(?:\.\/)+|\/+$/g, "")).map(compileGlob));
}

function isInsideRoot(path: string): boolean {
  return path !== ".." && !path.startsWith("../") && !isAbsolute(path);
}

function relativePath(root: string, path: string): string {
  return relative(root, resolve(root, path)).split(sep).join("/");
}

export function normalizeChangedFiles(root: string, changed: ChangedFilesMap): ChangedFilesMap {
  const normalized: ChangedFilesMap = new Map();
  for (const [input, ranges] of changed) {
    const path = relativePath(root, input);
    if (path === "" || !isInsideRoot(path) || ranges.length === 0) continue;
    normalized.set(path, [...(normalized.get(path) ?? []), ...ranges]);
  }
  return normalized;
}

/** Discover sources. In changed mode, candidates must have normalized relative keys. */
export async function discoverFiles(
  root: string,
  config: Pick<ResolvedConfig, "include" | "exclude">,
  paths?: readonly string[],
  changed?: ChangedFilesMap,
): Promise<string[]> {
  const include = compileGlobs(config.include);
  const exclude = compileGlobs([...config.exclude, "**/.git/**"]);
  const scopes = (paths?.length ? paths : ["."]).map((input) => {
    const path = relativePath(root, input);
    if (!isInsideRoot(path)) throw new Error(`Path is outside the project root: ${input}`);
    return path;
  });
  const files = new Set<string>();
  const directories = new Map([[".", true]]);

  const included = (path: string) => include.some((pattern) => pattern.test(path));
  const excluded = (path: string) => exclude.some((pattern) => pattern.test(path));
  function excludedByPath(path: string): boolean {
    for (let prefix = path; prefix !== "." && prefix !== ""; prefix = posix.dirname(prefix)) {
      if (excluded(prefix)) return true;
    }
    return false;
  }

  async function isRealDirectory(path: string): Promise<boolean> {
    const known = directories.get(path);
    if (known !== undefined) return known;
    const isDirectory = await isRealDirectory(posix.dirname(path)) && (await lstat(resolve(root, path))).isDirectory();
    directories.set(path, isDirectory);
    return isDirectory;
  }

  if (changed !== undefined) {
    for (const [path, ranges] of changed) {
      if (ranges.length === 0 || path === "" || !isInsideRoot(path) || relativePath(root, path) !== path) continue;
      if (!scopes.some((scope) => scope === "" || path === scope || path.startsWith(`${scope}/`))) continue;
      if (!included(path) || excludedByPath(path)) continue;
      try {
        if (await isRealDirectory(posix.dirname(path)) && (await lstat(resolve(root, path))).isFile()) files.add(path);
      } catch (error) {
        if (!(error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR"))) {
          throw error;
        }
      }
    }
    return [...files].sort();
  }

  async function walk(directory: string): Promise<void> {
    for (const entry of await readdir(resolve(root, directory), { withFileTypes: true })) {
      const path = directory ? `${directory}/${entry.name}` : entry.name;
      if (excluded(path)) continue;
      if (entry.isDirectory()) await walk(path);
      if (entry.isFile() && included(path)) files.add(path);
    }
  }

  for (const path of new Set(scopes)) {
    if (excludedByPath(path)) continue;
    if (path === "") {
      await walk(path);
      continue;
    }
    if (!await isRealDirectory(posix.dirname(path))) continue;
    const entry = await lstat(resolve(root, path));
    if (entry.isDirectory()) await walk(path);
    if (entry.isFile() && included(path)) files.add(path);
  }

  return [...files].sort();
}
