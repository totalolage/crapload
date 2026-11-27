import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  computeUnitCoverage,
  detectCoverageFormat,
  discoverDefaultCoverageFile,
  loadCoverage,
  normalizeCoveragePath,
  parseIstanbul,
  parseLcov,
} from "../../src/coverage/index.js";

function istanbulFile(...statements: [line: number, column: number, hits: number][]) {
  return {
    statementMap: Object.fromEntries(statements.map(([line, column], id) => [id, { start: { line, column } }])),
    s: Object.fromEntries(statements.map(([, , hits], id) => [id, hits])),
  };
}

describe("coverage inputs", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "crapload-coverage-"));
    await mkdir(join(root, "packages/api/src"), { recursive: true });
    await writeFile(join(root, "packages/api/src/api.ts"), "");
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("normalizes absolute, relative, Windows, and CI workspace paths", () => {
    for (const path of [
      join(root, "packages/api/src/api.ts"),
      "./packages/api/src/api.ts",
      "packages\\api\\src\\api.ts",
      "/home/runner/work/project/project/packages/api/src/api.ts",
      "D:\\a\\project\\project\\packages\\api\\src\\api.ts",
      "checkout/packages/api/src/api.ts",
    ]) {
      expect(normalizeCoveragePath(path, root)).toBe("packages/api/src/api.ts");
    }
    expect(normalizeCoveragePath("C:\\repo\\src\\index.ts", "c:\\REPO")).toBe("src/index.ts");
    expect(normalizeCoveragePath("./src/generated.ts", root)).toBe("src/generated.ts");
  });

  it("prefers the longest matching workspace suffix and exact relative paths", async () => {
    await mkdir(join(root, "src"));
    await writeFile(join(root, "src/api.ts"), "");
    expect(normalizeCoveragePath("/workspace/project/packages/api/src/api.ts", root)).toBe("packages/api/src/api.ts");
    expect(normalizeCoveragePath("src/api.ts", root)).toBe("src/api.ts");
  });

  it("only uses files as workspace suffix matches", async () => {
    await mkdir(join(root, "project/src/config.ts"), { recursive: true });
    await mkdir(join(root, "src"));
    await writeFile(join(root, "src/config.ts"), "");
    expect(normalizeCoveragePath("/workspace/project/src/config.ts", root)).toBe("src/config.ts");
  });

  it("keeps external paths distinct from source files with the same suffix", () => {
    const source = "packages/api/src/api.ts";
    expect(normalizeCoveragePath(`../sibling/${source}`, root)).toBe(`../sibling/${source}`);
    expect(normalizeCoveragePath(`/workspace/node_modules/example/${source}`, root)).not.toBe(source);
    expect(normalizeCoveragePath("/ci/other/missing.ts", "C:\\repo")).toBe("/ci/other/missing.ts");
  });

  it("matches Windows UNC source paths case-insensitively", () => {
    const data = parseLcov(
      "SF:\\\\SERVER\\Share\\Repo\\src\\a.ts\nDA:1,0\nend_of_record\n",
      "\\\\server\\share\\repo",
    );
    expect(data.get("src/a.ts")).toEqual({ lines: [{ line: 1, hits: 0 }] });
    expect(computeUnitCoverage(data.get("src/a.ts"), [{ start: 0, end: 12, startLine: 1, endLine: 1 }])).toBe(0);
  });

  it("identifies format by contents before using an extension hint", () => {
    expect(detectCoverageFormat("\uFEFF  {}", "wrong.info")).toBe("istanbul");
    expect(detectCoverageFormat("TN:test\r\nSF:src/file.ts\r\n", "wrong.json")).toBe("lcov");
    expect(detectCoverageFormat("broken", "coverage.JSON")).toBe("istanbul");
    expect(detectCoverageFormat("", "coverage.lcov")).toBe("lcov");
    expect(() => detectCoverageFormat("unknown", "report")).toThrow("Unrecognized coverage format");
  });

  it("loads Istanbul start coordinates and looks up hits by statement ID", () => {
    const data = parseIstanbul(JSON.stringify({
      "./packages/api/src/api.ts": {
        statementMap: {
          4: { start: { line: 3, column: 0 }, end: { line: 6, column: 11 } },
          7: { start: { line: 3, column: 18 } },
        },
        s: { 7: 0, 4: 3 },
      },
    }), root);

    expect(data.get("packages/api/src/api.ts")).toEqual({
      statements: [
        { line: 3, column: 0, hits: 3 },
        { line: 3, column: 18, hits: 0 },
      ],
    });
    expect(() => parseIstanbul("{", root)).toThrow("Invalid Istanbul coverage JSON");
    expect(() => parseIstanbul("[]", root)).toThrow("expected an object keyed by file path");
    expect(() => parseIstanbul('{"bad.ts":{"statementMap":{"4":{}},"s":{}}}', root)).toThrow('invalid statement "4"');
  });

  it("loads LCOV line records across files and test runs", () => {
    const data = parseLcov([
      "TN:first",
      "SF:/ci/repo/packages/api/src/api.ts",
      "DA:6,0,digest",
      "DA:7,2",
      "BRDA:6,1,0,-",
      "end_of_record",
      "TN:second",
      "SF:packages/api/src/api.ts",
      "DA:6,3",
      "end_of_record",
      "SF:./src/other.ts",
      "DA:4,0",
    ].join("\r\n"), root);

    expect(data.get("packages/api/src/api.ts")).toEqual({
      lines: [{ line: 6, hits: 3 }, { line: 7, hits: 2 }],
    });
    expect(data.get("src/other.ts")).toEqual({ lines: [{ line: 4, hits: 0 }] });
    expect(() => parseLcov("SF:src/file.ts\nDA:0,1", root)).toThrow("invalid line record");
    expect(() => parseLcov("invalid report", root)).toThrow("expected an SF record");
    expect(parseLcov(" \r\n", root)).toEqual(new Map());
  });

  it("merges reports by repository path and sums hits for matching positions", async () => {
    const files = ["first.json", "second.json", "first.lcov", "second.lcov"];
    await Promise.all([
      writeFile(join(root, files[0]), JSON.stringify({
        "/runner/project/packages/api/src/api.ts": istanbulFile([5, 2, 0], [5, 8, 4]),
      })),
      writeFile(join(root, files[1]), JSON.stringify({
        "C:\\project\\packages\\api\\src\\api.ts": istanbulFile([5, 2, 2], [6, 1, 3]),
        "packages/ui/src/ui.ts": istanbulFile([4, 0, 0]),
      })),
      writeFile(join(root, files[2]), "SF:packages/api/src/api.ts\nDA:5,0\nend_of_record\n"),
      writeFile(join(root, files[3]), "SF:/a/b/packages/api/src/api.ts\nDA:5,5\nDA:6,0\nend_of_record\n"),
    ]);

    const result = await loadCoverage(files, root);
    expect(result.files).toEqual(files.map(file => join(root, file)));
    expect(result.data).toEqual(new Map([
      ["packages/api/src/api.ts", {
        statements: [
          { line: 5, column: 2, hits: 2 },
          { line: 5, column: 8, hits: 4 },
          { line: 6, column: 1, hits: 3 },
        ],
        lines: [{ line: 5, hits: 5 }, { line: 6, hits: 0 }],
      }],
      ["packages/ui/src/ui.ts", { statements: [{ line: 4, column: 0, hits: 0 }] }],
    ]));
  });

  it("merges aliases and reports without collapsing co-located Istanbul statements", async () => {
    const path = "packages/api/src/api.ts";
    const first = JSON.stringify({
      [path]: istanbulFile([1, 2, 1], [1, 2, 0]),
      [join(root, path)]: istanbulFile([1, 2, 3], [1, 2, 0]),
    });
    await writeFile(join(root, "first.json"), first);
    await writeFile(join(root, "second.json"), JSON.stringify({
      [path]: istanbulFile([1, 2, 2], [1, 2, 0]),
    }));

    expect(parseIstanbul(first, root).get(path)?.statements?.map(statement => statement.hits)).toEqual([4, 0]);
    const result = await loadCoverage(["first.json", "second.json"], root);
    const coverage = result.data.get(path);
    expect(coverage?.statements?.map(statement => statement.hits)).toEqual([6, 0]);
    expect(computeUnitCoverage(coverage, [{ start: 1, end: 9, startLine: 1, endLine: 1 }], [0])).toBe(50);
  });

  it("returns the preferred default report and diagnoses explicit file errors", async () => {
    expect(await discoverDefaultCoverageFile(root)).toBeUndefined();
    await mkdir(join(root, "coverage"));
    const lcovFile = join(root, "coverage/lcov.info");
    const istanbulFile = join(root, "coverage/coverage-final.json");
    await writeFile(lcovFile, "");
    expect(await discoverDefaultCoverageFile(root)).toBe(lcovFile);
    await writeFile(istanbulFile, "{");
    expect(await discoverDefaultCoverageFile(root)).toBe(istanbulFile);

    await expect(loadCoverage(["missing.json"], root)).rejects.toThrow(/Cannot read coverage file .*missing\.json/);
    await expect(loadCoverage(["coverage"], root)).rejects.toThrow(/Cannot read coverage file .*coverage/);
    await expect(loadCoverage([istanbulFile], root)).rejects.toThrow(/coverage-final\.json.*Invalid Istanbul coverage JSON/);
    expect(await loadCoverage([], root)).toEqual({ files: [], data: new Map() });
  });
});

describe("computeUnitCoverage", () => {
  it("pools statement starts within source offsets, once for overlapping functions", () => {
    const coverage = {
      statements: [
        { line: 1, column: 3, hits: 1 },
        { line: 1, column: 10, hits: 1 },
        { line: 2, column: 4, hits: 0 },
        { line: 2, column: 7, hits: 1 },
        { line: 3, column: 1, hits: 4 },
      ],
      lines: [{ line: 1, hits: 1 }, { line: 2, hits: 1 }],
    };
    const spans = [
      { start: 10, end: 27, startLine: 1, endLine: 2 },
      { start: 23, end: 26, startLine: 2, endLine: 2 },
    ];

    expect(computeUnitCoverage(coverage, spans, [0, 20, 30])).toBe(50);
    expect(computeUnitCoverage(coverage, spans)).toBe(75);
  });

  it("uses inclusive body lines for LCOV and ignores unrelated lines", () => {
    const coverage = { lines: [{ line: 3, hits: 3 }, { line: 5, hits: 0 }, { line: 6, hits: 6 }] };
    const spans = [{ start: 14, end: 19, startLine: 3, endLine: 5 }];
    expect(computeUnitCoverage(coverage, spans)).toBe(50);
    expect(computeUnitCoverage({ ...coverage, statements: [] }, spans)).toBe(50);
  });

  it("treats no instrumentation inside the unit as fully covered", () => {
    const spans = [{ start: 5, end: 8, startLine: 1, endLine: 1 }];
    expect(computeUnitCoverage(undefined, spans)).toBe(100);
    expect(computeUnitCoverage({ statements: [] }, spans)).toBe(100);
    expect(computeUnitCoverage({ statements: [{ line: 1, column: 8, hits: 0 }] }, spans, [0])).toBe(100);
    expect(computeUnitCoverage({ lines: [{ line: 1, hits: 0 }] }, [])).toBe(100);
  });

  it("skips malformed statement coordinates when the source line map is supplied", () => {
    const coverage = {
      statements: [
        { line: 1, column: 2, hits: 1 },
        { line: 1, column: -1, hits: 0 },
        { line: 2, column: 0, hits: 0 },
      ],
    };
    const spans = [{ start: 0, end: 8, startLine: 1, endLine: 2 }];
    expect(computeUnitCoverage(coverage, spans, [0])).toBe(100);
  });
});
