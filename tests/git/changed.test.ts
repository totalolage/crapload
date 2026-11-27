import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getChangedFiles, GitError, parseUnifiedZeroDiff, unitOverlapsChangedRanges } from "../../src/git/index.js";

describe("parseUnifiedZeroDiff", () => {
  it("uses inclusive new-side ranges and skips deletion-only hunks", () => {
    const diff = [
      "diff --git a/src/first.ts b/src/first.ts",
      "--- a/src/first.ts",
      "+++ b/src/first.ts",
      "@@ -2 +2 @@ export function first() {",
      "-old line",
      "+++ b/hunk-content.ts",
      "@@ -7,3 +7,0 @@",
      "-removed first line",
      "-removed second line",
      "-removed third line",
      "@@ -12,0 +10,2 @@",
      "+added first line",
      "+added second line",
      "diff --git a/src/deleted.ts b/src/deleted.ts",
      "--- a/src/deleted.ts",
      "+++ /dev/null",
      "@@ -1,3 +0,0 @@",
      "-a",
      "-b",
      "-c",
      "diff --git a/src/new.ts b/src/new.ts",
      "--- /dev/null",
      "+++ b/src/new.ts",
      "@@ -0,0 +1,2 @@",
      "+one",
      "+two",
    ].join("\n");

    expect(parseUnifiedZeroDiff(diff)).toEqual(new Map([
      ["src/first.ts", [{ startLine: 2, endLine: 2 }, { startLine: 10, endLine: 11 }]],
      ["src/new.ts", [{ startLine: 1, endLine: 2 }]],
    ]));
  });

  it("decodes escaped controls alongside unquoted Unicode within a quoted path", () => {
    const diff = '--- /dev/null\n+++ "b/é\\tfile.ts"\n@@ -0,0 +1 @@\n+added\n';
    expect(parseUnifiedZeroDiff(diff)).toEqual(new Map([
      ["é\tfile.ts", [{ startLine: 1, endLine: 1 }]],
    ]));
  });

  it("returns repository-relative paths when a root is supplied", () => {
    const diff = "--- /dev/null\n+++ b/src/new.ts\n@@ -0,0 +1 @@\n+new\n";
    expect(parseUnifiedZeroDiff(diff, tmpdir())).toEqual(new Map([
      ["src/new.ts", [{ startLine: 1, endLine: 1 }]],
    ]));
  });
});

describe("unitOverlapsChangedRanges", () => {
  it("counts both endpoints and leaves gaps between hunks untouched", () => {
    const ranges = [{ startLine: 3, endLine: 5 }, { startLine: 9, endLine: 10 }];
    expect(unitOverlapsChangedRanges({ line: 1, endLine: 3 }, ranges)).toBe(true);
    expect(unitOverlapsChangedRanges({ line: 5, endLine: 8 }, ranges)).toBe(true);
    expect(unitOverlapsChangedRanges({ line: 6, endLine: 8 }, ranges)).toBe(false);
    expect(unitOverlapsChangedRanges({ line: 1, endLine: 10 }, undefined)).toBe(false);
  });
});

describe("getChangedFiles", () => {
  let root: string;

  function git(...args: string[]): string {
    return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  }

  function commit(message: string): void {
    git("add", "--all");
    git("-c", "user.name=Test", "-c", "user.email=test@example.test", "-c", "commit.gpgsign=false", "commit", "-qm", message);
  }

  function write(path: string, ...lines: string[]): Promise<void> {
    return writeFile(join(root, path), `${lines.join("\n")}\n`);
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "crapload-git-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("uses the merge base of a diverged ref and HEAD", async () => {
    git("init", "-q", "-b", "main");
    await write("changes.ts", "one", "two", "three", "four");
    commit("common ancestor");
    git("branch", "feature");
    await write("changes.ts", "main one", "two", "three", "four");
    commit("main-only edit");
    git("switch", "-q", "feature");
    await write("changes.ts", "one", "two", "three", "feature four");
    commit("feature edit");

    expect(await getChangedFiles(root)).toEqual(new Map());
    expect(await getChangedFiles(root, "main")).toEqual(new Map([
      ["changes.ts", [{ startLine: 4, endLine: 4 }]],
    ]));
  });

  it("includes staged, unstaged, and nonignored untracked lines", async () => {
    git("init", "-q", "-b", "main");
    const quoted = 'tab\tand "quotes" café.ts';
    await write(".gitignore", "*.ignored");
    await write("with space.ts", "a", "b", "c", "d");
    await write(quoted, "old");
    await write("removed.ts", "gone");
    commit("initial files");
    await write("with space.ts", "a", "staged", "c", "d");
    git("add", "--", "with space.ts");
    await write("with space.ts", "a", "staged", "c", "unstaged");
    await write(quoted, "new");
    await unlink(join(root, "removed.ts"));
    await writeFile(join(root, "new\nfile.ts"), "first\r\nsecond");
    await writeFile(join(root, "empty.ts"), "");
    await write("outside.ignored", "ignored");

    expect(await getChangedFiles(root, "HEAD")).toEqual(new Map([
      ["with space.ts", [{ startLine: 2, endLine: 2 }, { startLine: 4, endLine: 4 }]],
      [quoted, [{ startLine: 1, endLine: 1 }]],
      ["new\nfile.ts", [{ startLine: 1, endLine: 2 }]],
    ]));
  });

  it("projects committed edits around local insertions, replacements, and deletions", async () => {
    git("init", "-q", "-b", "main");
    await write("changes.ts", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine");
    await write("removed.ts", "original");
    commit("base");
    git("switch", "-qc", "feature");
    await write("changes.ts", "one", "branch two", "branch three", "four", "branch five", "six", "branch seven", "eight", "nine");
    await write("removed.ts", "committed edit");
    commit("branch edits");
    await write("changes.ts", "local intro", "one", "branch two", "branch three", "four", "branch five", "six", "branch seven", "eight", "nine");
    git("add", "--", "changes.ts");
    await write("changes.ts", "local intro", "one", "branch two", "local inside", "branch three", "four", "six", "worktree seven", "eight", "nine");
    await unlink(join(root, "removed.ts"));

    expect(await getChangedFiles(root, "main")).toEqual(new Map([
      ["changes.ts", [
        { startLine: 1, endLine: 1 },
        { startLine: 3, endLine: 5 },
        { startLine: 8, endLine: 8 },
      ]],
    ]));
  });

  it("preserves a committed line that both direct worktree diffs match as unchanged", async () => {
    git("init", "-q", "-b", "main");
    await write("move.ts", "A", "B", "C");
    commit("base");
    git("switch", "-qc", "feature");
    await write("move.ts", "B", "C", "A");
    commit("move A");
    await write("move.ts", "A");

    expect(await getChangedFiles(root, "main")).toEqual(new Map([
      ["move.ts", [{ startLine: 1, endLine: 1 }]],
    ]));
  });

  it("drops committed ranges after a local binary replacement and retains them after a mode edit", async () => {
    git("init", "-q", "-b", "main");
    await write("binary.ts", "original");
    await write("mode.ts", "original");
    commit("base");
    git("switch", "-qc", "feature");
    await write("binary.ts", "committed edit");
    await write("mode.ts", "committed edit");
    commit("branch edits");
    await writeFile(join(root, "binary.ts"), Buffer.from([0, 1, 2]));
    git("update-index", "--chmod=+x", "mode.ts");
    git("config", "core.filemode", "false");

    expect(await getChangedFiles(root, "main")).toEqual(new Map([
      ["mode.ts", [{ startLine: 1, endLine: 1 }]],
    ]));
  });

  it("treats a rename destination as added even when the contents match", async () => {
    git("init", "-q", "-b", "main");
    await write("source.ts", "first", "second");
    commit("base");
    git("mv", "source.ts", "destination.ts");

    expect(await getChangedFiles(root)).toEqual(new Map([
      ["destination.ts", [{ startLine: 1, endLine: 2 }]],
    ]));
  });

  it("uses paths relative to the requested root to scope a nested working tree", async () => {
    git("init", "-q", "-b", "main");
    await mkdir(join(root, "package"));
    await write("outside.ts", "before");
    await write("package/inside.ts", "before");
    commit("base");
    await write("outside.ts", "after");
    await write("package/inside.ts", "after");
    await write("package/new.ts", "first", "second");

    expect(await getChangedFiles(join(root, "package"))).toEqual(new Map([
      ["inside.ts", [{ startLine: 1, endLine: 1 }]],
      ["new.ts", [{ startLine: 1, endLine: 2 }]],
    ]));
  });

  it("checks the current contents of staged files before the first commit", async () => {
    git("init", "-q", "-b", "main");
    await write("first.ts", "staged");
    await write("removed.ts", "staged");
    git("add", "--all");
    await write("first.ts", "local", "staged");
    await unlink(join(root, "removed.ts"));

    expect(await getChangedFiles(root)).toEqual(new Map([
      ["first.ts", [{ startLine: 1, endLine: 2 }]],
    ]));
    await expect(getChangedFiles(root, "main")).rejects.toBeInstanceOf(GitError);
  });

  it("reports invalid refs and non-repositories as GitError", async () => {
    await expect(getChangedFiles(root)).rejects.toBeInstanceOf(GitError);
    git("init", "-q", "-b", "main");
    await write("initial.ts", "initial");
    commit("base");
    await expect(getChangedFiles(root, "missing-ref")).rejects.toBeInstanceOf(GitError);
    await expect(getChangedFiles(root, "--help")).rejects.toBeInstanceOf(GitError);
  });

  it("maps Git lines to TypeScript lines for tracked and untracked source", async () => {
    git("init", "-q", "-b", "main");
    await writeFile(join(root, "tracked.ts"), "const a = 1;\rconst b = 2;\nconst c = 3;\n");
    commit("base");
    git("switch", "-qc", "feature");
    await writeFile(join(root, "tracked.ts"), "const a = 1;\rconst b = 2;\nconst c = 4;\n");
    commit("branch edit");
    await writeFile(join(root, "tracked.ts"), "const a = 1;\rconst b = 3;\nconst c = 4;\n");
    await writeFile(join(root, "untracked.ts"), "const a = 1;\rconst b = 2;\u2028const c = 3;\r\n");

    expect(await getChangedFiles(root)).toEqual(new Map([
      ["tracked.ts", [{ startLine: 1, endLine: 2 }]],
      ["untracked.ts", [{ startLine: 1, endLine: 3 }]],
    ]));
    expect((await getChangedFiles(root, "main")).get("tracked.ts")).toEqual([{ startLine: 1, endLine: 3 }]);
  });

  it("discards inherited Git diff context settings", async () => {
    git("init", "-q", "-b", "main");
    await write("changes.ts", "one", "two", "three");
    commit("base");
    await write("changes.ts", "one", "edited", "three");

    vi.stubEnv("GIT_DIFF_OPTS", "--unified=3");
    try {
      expect((await getChangedFiles(root)).get("changes.ts")).toEqual([{ startLine: 2, endLine: 2 }]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("reports an unresolved index even if its working file matches HEAD", async () => {
    git("init", "-q", "-b", "main");
    await write("conflict.ts", "base");
    commit("base");
    git("switch", "-qc", "feature");
    await write("conflict.ts", "feature");
    commit("feature edit");
    git("switch", "-q", "main");
    await write("conflict.ts", "main");
    commit("main edit");
    expect(() => git("-c", "user.name=Test", "-c", "user.email=test@example.test", "merge", "feature")).toThrow();
    await write("conflict.ts", "main");

    await expect(getChangedFiles(root)).rejects.toThrow("unresolved Git index conflicts");
  });

  it("ignores submodule patches even when inline submodule diffs are configured", async () => {
    git("init", "-q", "-b", "main");
    await mkdir(join(root, "submodule"));
    git("-C", "submodule", "init", "-q", "-b", "main");
    await write("submodule/inside.ts", "old");
    git("-C", "submodule", "add", "--all");
    git("-C", "submodule", "-c", "user.name=Test", "-c", "user.email=test@example.test",
      "-c", "commit.gpgsign=false", "commit", "-qm", "submodule commit");
    const subHead = git("-C", "submodule", "rev-parse", "HEAD");
    git("update-index", "--add", "--cacheinfo", `160000,${subHead},submodule`);
    git("-c", "user.name=Test", "-c", "user.email=test@example.test", "-c", "commit.gpgsign=false", "commit", "-qm", "parent commit");
    git("config", "diff.submodule", "diff");
    await write("submodule/inside.ts", "new");
    git("-C", "submodule", "add", "--all");
    git("-C", "submodule", "-c", "user.name=Test", "-c", "user.email=test@example.test",
      "-c", "commit.gpgsign=false", "commit", "-qm", "submodule edit");
    expect(git("diff", "HEAD")).toContain("+++ b/submodule/inside.ts");

    expect(await getChangedFiles(root, "HEAD")).toEqual(new Map());
  });
});
