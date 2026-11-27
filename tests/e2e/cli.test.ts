import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AnalyzeReport, BaselineFile, CalibrateAnalysisResult, CalibrateSampleFile } from "../../src/types.js";

const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const version: string = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;
const simple = `export function simple(value: number) {
  const next = value + 1;
  return next;
}
`;
const hotspot = `export function hotspot(value: number) {
  if (value > 4 && value < 9) {
    return value * 2;
  }
  return value + 1;
}
`;

describe("compiled CLI", { timeout: 120_000 }, () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "crapload-cli-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function write(file: string, content: string): void {
    writeFileSync(join(root, file), content);
  }

  function run(args: string[], expectedCode = 0): string {
    const result = spawnSync(process.execPath, [cli, ...args], {
      cwd: root, encoding: "utf8", timeout: 30_000,
    });
    if (result.error) throw result.error;
    expect(result.status, `${args.join(" ")}\n${result.stderr}\n${result.stdout}`).toBe(expectedCode);
    if (expectedCode === 2) {
      expect(result.stdout).toBe("");
      return result.stderr;
    }
    expect(result.stderr).toBe("");
    return result.stdout;
  }

  function report(args: string[], expectedCode = 0): AnalyzeReport {
    return JSON.parse(run([...args, "--format", "json"], expectedCode));
  }

  function git(...args: string[]): void {
    execFileSync("git", ["-c", "user.name=CLI Test", "-c", "user.email=cli@example.com",
      "-c", "commit.gpgsign=false", ...args], { cwd: root, stdio: "pipe" });
  }

  it("prints help and the package version and reports input errors", () => {
    expect(run(["--help"])).toContain("Usage: crapload [paths...] [options]");
    expect(run(["calibrate", "analyze", "--help"])).toContain("--ratings <file>");
    expect(run(["--version"])).toBe(`${version}\n`);
    expect(run(["--bogus"], 2)).toMatch(/^crapload: .*--bogus/);
    expect(run(["--coverage", "missing.json"], 2)).toMatch(/Cannot read coverage file ".*missing\.json"/);
  });

  it("audits in static mode by default and renders all report formats", () => {
    write("example.ts", hotspot);
    expect(run([])).toContain("1 unit analyzed (complexity score)");
    expect(report([])).toMatchObject({
      mode: "static", coverageFiles: [],
      summary: { analyzed: 1, passed: true },
      results: [{ id: "example.ts::hotspot", coverage: null }],
    });
    expect(run(["--format", "agent"]).trim()).toMatch(/^STATUS: PASS \([^\n]+\)$/);
    const agent = run(["--max-complexity", "0", "--format", "agent"], 1).trim();
    expect(agent).toContain("1. example.ts:1 hotspot");
    expect(agent.split("\n").at(-1)).toBe("STATUS: FAIL (1 unit exceeds maxComplexity 0)");
    const sarif = JSON.parse(run(["--max-complexity", "0", "--format", "sarif"], 1));
    expect(sarif.version).toBe("2.1.0");
    expect(sarif.runs[0].results[0].locations[0].physicalLocation).toEqual({
      artifactLocation: { uri: "example.ts" }, region: { startLine: 1 },
    });
  });

  it("reads Istanbul and LCOV coverage and can bypass discovered coverage", () => {
    write("example.ts", simple);
    mkdirSync(join(root, "coverage"));
    const istanbul = "coverage/coverage-final.json";
    const lcov = "coverage/lcov.info";
    write(istanbul, JSON.stringify({
      [join(root, "example.ts")]: {
        statementMap: { 0: { start: { line: 2, column: 2 } }, 1: { start: { line: 3, column: 2 } } },
        s: { 0: 1, 1: 0 },
      },
    }));
    write(lcov, "SF:example.ts\nDA:2,0\nDA:3,0\nend_of_record\n");
    for (const [file, coverage] of [[istanbul, 50], [lcov, 0]] as const) {
      expect(report(["--coverage", file])).toMatchObject({
        mode: "crap", results: [{ id: "example.ts::simple", coverage }],
      });
    }
    expect(report([]).results[0].coverage).toBe(50);
    expect(report(["--no-coverage"])).toMatchObject({
      mode: "static", coverageFiles: [], results: [{ coverage: null }],
    });
  });

  it("restricts the audit to units changed since an explicit Git ref", () => {
    git("init", "-q");
    write("example.ts", simple + "\n" + hotspot);
    git("add", "example.ts");
    git("commit", "-qm", "Initial functions");
    git("tag", "starting-point");
    write("example.ts", simple + "\n" + hotspot.replace("value * 2", "value * 3"));
    git("add", "example.ts");
    git("commit", "-qm", "Change one function");
    expect(report(["--changed", "starting-point"]).results.map(({ id }) => id)).toEqual(["example.ts::hotspot"]);
  });

  it("round trips a static baseline, enforcing regressions, new units, and strict improvements", () => {
    const file = "crapload-baseline.json";
    const audit = ["--no-coverage", "--baseline", file];
    write("crapload.config.json", JSON.stringify({ calibrationFactor: 1 }));
    write("example.ts", hotspot);
    run(["baseline", "--no-coverage", "--max-complexity", "4"]);
    const baseline: BaselineFile = JSON.parse(readFileSync(join(root, file), "utf8"));
    expect(baseline.maxScore).toBe(4);
    expect(Object.keys(baseline.entries)).toEqual(["example.ts::hotspot"]);
    expect(report([...audit, "--strict-baseline"])).toMatchObject({
      summary: { passed: true, thresholds: { maxComplexity: 4 } }, violations: [],
    });

    write("example.ts", hotspot.replace("return value * 2;", "if (value % 2) return value * 2;\n    return value ** 2;"));
    expect(report(audit, 1).violations).toMatchObject([{ id: "example.ts::hotspot", reason: "baseline-regression" }]);

    write("example.ts", hotspot + "\n" + hotspot.replace("hotspot", "newUnit"));
    expect(report(audit, 1).violations).toMatchObject([
      { id: "example.ts::newUnit", reason: "new-unit-exceeds-max-score", limit: 4 },
    ]);
    expect(report([...audit, "--max-complexity", "100"]).summary.thresholds.maxComplexity).toBe(100);

    write("example.ts", simple.replace("simple", "hotspot"));
    const quiet = run([...audit, "--quiet"]);
    expect(quiet).toBe("Baseline scores can be tightened for 1 unit.\nRun crapload baseline to update it.\n");
    expect(report([...audit, "--strict-baseline"], 1).violations).toMatchObject([
      { id: "example.ts::hotspot", reason: "baseline-tightenable" },
    ]);
  });

  it("round trips a coverage baseline and enforces strict improvements", () => {
    const file = "saved.json";
    const coverage = ["--coverage", "lcov.info"];
    const audit = [...coverage, "--baseline", file];
    write("example.ts", simple);
    write("lcov.info", "SF:example.ts\nDA:2,0\nDA:3,0\nend_of_record\n");
    run(["baseline", ...coverage, "--max-score", "1.5", "--out", file]);
    const baseline: BaselineFile = JSON.parse(readFileSync(join(root, file), "utf8"));
    expect(baseline).toMatchObject({ maxScore: 1.5, entries: { "example.ts::simple": { score: expect.any(Number) } } });
    expect(report([...audit, "--strict-baseline"])).toMatchObject({
      mode: "crap", summary: { passed: true, thresholds: { maxScore: 1.5 } }, violations: [],
    });

    write("lcov.info", "SF:example.ts\nDA:2,1\nDA:3,1\nend_of_record\n");
    expect(report(audit).baseline?.tightenable).toMatchObject([{ id: "example.ts::simple" }]);
    expect(report([...audit, "--strict-baseline"], 1).violations).toMatchObject([
      { id: "example.ts::simple", reason: "baseline-tightenable" },
    ]);
  });

  it("creates a calibration kit and analyzes ratings for its sampled functions", () => {
    write("example.ts", simple + "\n" + hotspot);
    expect(run(["calibrate", "sample", "--out-dir", "round", "--count", "2", "--seed", "17"]))
      .toContain("blind-ranking.html");
    const samplePath = "round/sample.json";
    const sample: CalibrateSampleFile = JSON.parse(readFileSync(join(root, samplePath), "utf8"));
    expect(sample).toMatchObject({ schemaVersion: 1, seed: 17 });
    expect(sample.items.map(({ id }) => id).sort()).toEqual(["example.ts::hotspot", "example.ts::simple"]);
    const html = readFileSync(join(root, "round/blind-ranking.html"), "utf8");
    expect(html).toMatch(/<!doctype html>/i);

    write("ratings.json", JSON.stringify({
      schemaVersion: 1, ratings: [
        { id: "example.ts::simple", rating: 1 },
        { id: "example.ts::hotspot", rating: 5 },
      ],
    }));
    const result: CalibrateAnalysisResult = JSON.parse(run([
      "calibrate", "analyze", "--sample", samplePath, "--ratings", "ratings.json", "--format", "json",
    ]));
    expect(result.rounds).toHaveLength(1);
    expect(result.correlations.score).toBe(1);
  });
});
