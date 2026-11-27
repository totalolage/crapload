import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveConfig } from "../../src/config.js";
import { discoverFiles } from "../../src/core/discover.js";
import { analyzeProjectFiles } from "../../src/core/project.js";
import type { AnalyzeFile } from "../../src/core/project.js";
import type { UnitResult } from "../../src/types.js";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "crapload-project-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function write(path: string, source = "export const fixture = true;"): Promise<void> {
  const file = join(root, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, source);
}

function unit(path: string, name: string, line: number, endLine: number, score: number): UnitResult {
  return {
    id: `${path}::${name}`,
    name,
    path,
    line,
    endLine,
    lines: endLine - line + 1,
    functions: 1,
    coverage: null,
    cyclomatic: 1,
    rawComplexity: 1,
    calibratedComplexity: 1,
    ordering: 0,
    score,
    sources: { operations: 0, conditions: 0, nesting: 0, paths: 0, ordering: 0, variables: 0, baseline: 1 },
    causes: [],
    upward: [],
    statements: [],
    variables: [],
  };
}

describe("discoverFiles", () => {
  it("filters and sorts root-relative sources using the default globs", async () => {
    await Promise.all([
      write("src/z.cts"),
      write("app.ts"),
      write("src/nested/a.mts"),
      write("src/a.tsx"),
      write("src/a.d.ts"),
      write("src/a.pw.ts"),
      write("src/node_modules/a.ts"),
      write(".git/hooks/a.ts"),
      write("dist/a.ts"),
      write("generated/a.ts"),
      write("scripts/a.ts"),
      write("src/a.js"),
    ]);

    expect(await discoverFiles(root, resolveConfig())).toEqual([
      "app.ts", "src/a.tsx", "src/nested/a.mts", "src/z.cts",
    ]);
  });

  it("intersects explicit file and directory scopes with configured globs", async () => {
    await Promise.all([
      write("src/a1.ts"),
      write("src/a2.tsx"),
      write("src/other.ts"),
      write("src/generated/a3.ts"),
      write("src-sibling/a4.ts"),
      write("tools/a5.ts"),
    ]);
    const config = resolveConfig({
      include: ["./{src,src-sibling,tools}/**/a[1-5].{ts,tsx}"],
      exclude: ["src/generated"],
    });

    expect(await discoverFiles(root, config, [join(root, "src/a1.ts"), "src", "src/generated", "src/other.ts"]))
      .toEqual(["src/a1.ts", "src/a2.tsx"]);
  });

  it.each([
    ["app/[[]slug]/**/*.tsx", "app/[slug]/page.tsx", "app/slug/page.tsx"],
    ["app/[[]slug[]]/**/*.tsx", "app/[slug]/page.tsx", "app/slug/page.tsx"],
    [String.raw`src/pages/\[id\].ts`, "src/pages/[id].ts", "src/pages/i.ts"],
  ])("matches literal brackets in %s", async (pattern, path, other) => {
    await write(path);
    await write(other);
    const include = resolveConfig({ include: [pattern] });
    const exclude = resolveConfig({ exclude: [pattern] });
    const ranges = [{ startLine: 1, endLine: 1 }];
    const changed = new Map([[path, ranges], [other, ranges]]);

    expect(await discoverFiles(root, include)).toEqual([path]);
    expect(await discoverFiles(root, include, undefined, changed)).toEqual([path]);
    expect(await discoverFiles(root, exclude)).toEqual([other]);
    expect(await discoverFiles(root, exclude, undefined, changed)).toEqual([other]);
  });

  it("does not traverse symbolic links, even when a scoped path includes one", async () => {
    await write("src/a.ts");
    await symlink(root, join(root, "src", "cycle"), "junction");
    const config = resolveConfig();
    expect(await discoverFiles(root, config)).toEqual(["src/a.ts"]);
    expect(await discoverFiles(root, config, ["src/cycle/src/a.ts"])).toEqual([]);
    expect(await discoverFiles(root, config, undefined, new Map([
      ["src/cycle/src/a.ts", [{ startLine: 1, endLine: 1 }]],
    ]))).toEqual([]);
  });

  it("rejects an explicit path outside the project", async () => {
    await expect(discoverFiles(root, resolveConfig(), ["../outside.ts"]))
      .rejects.toThrow("Path is outside the project root");
  });
});

describe("analyzeProjectFiles", () => {
  it("loads configuration and summarizes static scores against the static threshold", async () => {
    await write("crapload.config.json", JSON.stringify({
      include: ["src/**"], thresholds: { maxScore: 1, maxComplexity: 30 }, calibrationFactor: 0.1,
    }));
    await write("src/fixture.ts", "fixture source");
    await write("outside.ts");
    const analyzeFile = vi.fn<AnalyzeFile>((path) => ({
      results: [unit(path, "low", 1, 1, 10), unit(path, "atLimit", 2, 2, 30), unit(path, "high", 3, 5, 100)],
      skipped: [{ path, line: 6, reason: "fixture skip" }],
    }));

    const report = await analyzeProjectFiles(analyzeFile, { root });
    expect(analyzeFile).toHaveBeenCalledExactlyOnceWith(
      "src/fixture.ts", "fixture source", expect.objectContaining({ calibrationFactor: 0.1 }), undefined,
    );
    expect(report).toMatchObject({
      schemaVersion: 1,
      mode: "static",
      root,
      calibrationFactor: 0.1,
      coverageFiles: [],
      summary: {
        analyzed: 3,
        skipped: 1,
        passed: false,
        violations: 1,
        thresholds: { maxScore: 1, maxComplexity: 30 },
        distribution: { max: 100, atLeast10: 3, atLeast30: 2, atLeast100: 1 },
      },
      violations: [{ id: "src/fixture.ts::high", reason: "exceeds-max-complexity", score: 100, limit: 30 }],
      skipped: [{ path: "src/fixture.ts", line: 6, reason: "fixture skip" }],
    });
  });

  it("uses coverage mode for every file when a coverage report is supplied", async () => {
    await write("a.ts");
    await write("b.ts");
    const config = resolveConfig({ thresholds: { maxScore: 40, maxComplexity: 1 } });
    const fileCoverage = { statements: [{ line: 1, column: 0, hits: 0 }] };
    const analyzeFile = vi.fn<AnalyzeFile>((path) => ({ results: [unit(path, "fixture", 1, 1, 31)], skipped: [] }));
    const report = await analyzeProjectFiles(analyzeFile, {
      root,
      config,
      coverage: { files: ["coverage-final.json"], data: new Map([["a.ts", fileCoverage]]) },
      thresholds: { maxScore: 30 },
    });

    expect(analyzeFile.mock.calls.map(([path, , , coverage]) => [path, coverage])).toEqual([
      ["a.ts", fileCoverage], ["b.ts", { lines: [] }],
    ]);
    expect(report.mode).toBe("crap");
    expect(report.coverageFiles).toEqual(["coverage-final.json"]);
    expect(report.summary.thresholds).toEqual({ maxScore: 30, maxComplexity: 1 });
    expect(report.violations).toEqual([
      { id: "a.ts::fixture", reason: "exceeds-max-score", score: 31, limit: 30 },
      { id: "b.ts::fixture", reason: "exceeds-max-score", score: 31, limit: 30 },
    ]);
  });

  it("only parses changed files in scope and keeps units overlapping inclusive changed lines", async () => {
    await Promise.all([
      write("src/touched.ts", "touched source"),
      write("src/untouched.ts"),
      write("src/empty-ranges.ts"),
      write("src/generated/ignored.ts"),
      write("src-sibling/outside.ts"),
    ]);
    const config = resolveConfig();
    const analyzeFile = vi.fn<AnalyzeFile>((path) => ({
      results: [
        unit(path, "atRangeStart", 2, 5, 12),
        unit(path, "atRangeEnd", 8, 10, 11),
        unit(path, "untouched", 11, 12, 120),
      ],
      skipped: [],
    }));
    const ranges = [{ startLine: 5, endLine: 5 }];
    const report = await analyzeProjectFiles(analyzeFile, {
      root,
      config,
      paths: ["src"],
      changed: new Map([
        [join(root, "src/touched.ts"), ranges],
        ["./src/touched.ts", [{ startLine: 8, endLine: 8 }]],
        ["src/empty-ranges.ts", []],
        ["src/deleted.ts", ranges],
        ["src/generated/ignored.ts", ranges],
        ["src-sibling/outside.ts", ranges],
      ]),
    });

    expect(analyzeFile).toHaveBeenCalledExactlyOnceWith("src/touched.ts", "touched source", config, undefined);
    expect(report.results.map((result) => result.name)).toEqual(["atRangeStart", "atRangeEnd"]);
    expect(report.summary.passed).toBe(true);
    expect(report.summary.distribution).toEqual({ max: 12, atLeast10: 2, atLeast30: 0, atLeast100: 0 });
  });

  it("reports a passing empty analysis for an empty changed-file map", async () => {
    await write("a.ts");
    const analyzeFile = vi.fn<AnalyzeFile>();
    const report = await analyzeProjectFiles(analyzeFile, { root, changed: new Map() });

    expect(analyzeFile).not.toHaveBeenCalled();
    expect(report.summary).toMatchObject({
      analyzed: 0,
      passed: true,
      violations: 0,
      distribution: { max: 0, atLeast10: 0, atLeast30: 0, atLeast100: 0 },
    });
  });
});
