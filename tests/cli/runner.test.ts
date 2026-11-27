import { describe, expect, it, vi } from "vitest";
import { runCli } from "../../src/cli/index.js";
import type { CliDeps } from "../../src/cli/index.js";
import { resolveConfig } from "../../src/config.js";
import type { AnalyzeReport, BaselineFile, CalibrateAnalysisResult, LoadedCoverage } from "../../src/types.js";
import { passingReport, report, unit } from "../formatters/fixtures.js";

const config = resolveConfig({ baseline: { file: "config/baseline.json", tolerance: 1.5 } });
const baseline: BaselineFile = { schemaVersion: 1, calibrationFactor: 0.0725, maxScore: 30, entries: {} };
const coverage: LoadedCoverage = { files: ["coverage/lcov.info"], data: new Map() };
const calibrationResult: CalibrateAnalysisResult = {
  correlations: { score: 0.6, lines: 0.4, cyclomatic: 0.3, comparisons: {} },
  rounds: [],
  components: [],
  buckets: [],
  disagreements: [],
};

function setup() {
  const deps = {
    loadConfig: vi.fn<CliDeps["loadConfig"]>().mockResolvedValue(config),
    analyzeProject: vi.fn<CliDeps["analyzeProject"]>().mockResolvedValue(passingReport),
    loadCoverage: vi.fn<CliDeps["loadCoverage"]>().mockResolvedValue(coverage),
    discoverDefaultCoverageFile: vi.fn<CliDeps["discoverDefaultCoverageFile"]>().mockResolvedValue(undefined),
    getChangedFiles: vi.fn<CliDeps["getChangedFiles"]>().mockResolvedValue(new Map()),
    createBaseline: vi.fn<CliDeps["createBaseline"]>().mockReturnValue(baseline),
    readBaseline: vi.fn<CliDeps["readBaseline"]>().mockResolvedValue(baseline),
    writeBaseline: vi.fn<CliDeps["writeBaseline"]>().mockResolvedValue(undefined),
    applyBaselineToReport: vi.fn<CliDeps["applyBaselineToReport"]>().mockReturnValue(passingReport),
    runCalibrateSample: vi.fn<CliDeps["runCalibrateSample"]>().mockResolvedValue({
      sample: { schemaVersion: 1, root: "/project", seed: 42, calibrationFactor: 0.0725, items: [] },
      samplePath: "/project/round/sample.json",
      htmlPath: "/project/round/blind-ranking.html",
    }),
    runCalibrateAnalyze: vi.fn<CliDeps["runCalibrateAnalyze"]>().mockResolvedValue(calibrationResult),
    formatCalibrationAnalysis: vi.fn<CliDeps["formatCalibrationAnalysis"]>().mockReturnValue("Candidate Spearman: 0.6"),
    version: "0.1.0",
  } satisfies CliDeps;
  const io = { stdout: vi.fn<(line: string) => void>(), stderr: vi.fn<(line: string) => void>() };
  return { deps, io, run: (args: string[]) => runCli(args, deps, io) };
}

describe("runCli", () => {
  it("runs an audit against merged coverage files and forwards root, refs, paths, and thresholds", async () => {
    const { deps, io, run } = setup();
    const ranges = new Map([["src/index.ts", [{ startLine: 1, endLine: 4 }]]]);
    deps.getChangedFiles.mockResolvedValueOnce(ranges);
    expect(await run([
      "src", "--root", "/project", "--config", "custom.json", "--coverage", "a.lcov",
      "--coverage", "b.json", "--changed", "--max-score", "40", "--max-complexity", "18",
      "--format", "json",
    ])).toBe(0);
    expect(deps.loadConfig).toHaveBeenCalledWith("/project", "custom.json");
    expect(deps.loadCoverage).toHaveBeenCalledWith(["a.lcov", "b.json"], "/project");
    expect(deps.getChangedFiles).toHaveBeenCalledWith("/project", "origin/main");
    expect(deps.discoverDefaultCoverageFile).not.toHaveBeenCalled();
    expect(deps.analyzeProject).toHaveBeenCalledWith({
      root: "/project", paths: ["src"], config, coverage, changed: ranges,
      thresholds: { maxScore: 40, maxComplexity: 18 },
    });
    expect(JSON.parse(io.stdout.mock.calls[0][0])).toEqual(passingReport);
    expect(io.stderr).not.toHaveBeenCalled();
  });

  it("auto-discovers coverage and falls back to static scoring when coverage is absent", async () => {
    const { deps, run } = setup();
    deps.discoverDefaultCoverageFile.mockResolvedValueOnce("coverage/lcov.info");
    expect(await run(["--root", "/project"])).toBe(0);
    expect(deps.loadCoverage).toHaveBeenCalledWith(["coverage/lcov.info"], "/project");
    expect(deps.analyzeProject.mock.calls[0][0]?.coverage).toBe(coverage);

    expect(await run(["--root", "/project"])).toBe(0);
    expect(deps.analyzeProject.mock.calls[1][0]?.coverage).toBeUndefined();
    expect(deps.loadCoverage).toHaveBeenCalledTimes(1);
  });

  it("bypasses coverage discovery and loading in forced static mode", async () => {
    const { deps, io, run } = setup();
    deps.analyzeProject.mockResolvedValueOnce({ ...passingReport, mode: "static", coverageFiles: [] });
    expect(await run(["--no-coverage", "--coverage", "optional.json", "--quiet"])).toBe(0);
    expect(deps.loadCoverage).not.toHaveBeenCalled();
    expect(deps.discoverDefaultCoverageFile).not.toHaveBeenCalled();
    expect(deps.analyzeProject.mock.calls[0][0]?.coverage).toBeUndefined();
    expect(io.stdout).not.toHaveBeenCalled();
  });

  it("returns 1 for coverage and static thresholds even with an explicit --top of zero", async () => {
    const { deps, io, run } = setup();
    deps.analyzeProject.mockResolvedValueOnce(report).mockResolvedValueOnce({
      ...report,
      mode: "static",
      coverageFiles: [],
      violations: [{ id: unit.id, reason: "exceeds-max-complexity", score: unit.score, limit: 15 }],
    });
    expect(await run(["--format", "agent", "--top", "0", "--quiet"])).toBe(1);
    expect(io.stdout).toHaveBeenLastCalledWith("STATUS: FAIL (1 unit exceeds maxScore 30)\n");
    expect(await run(["--no-coverage", "--format", "agent", "--top", "0"])).toBe(1);
    expect(io.stdout).toHaveBeenLastCalledWith("STATUS: FAIL (1 unit exceeds maxComplexity 15)\n");
    expect(io.stderr).not.toHaveBeenCalled();
  });

  it("writes a baseline to the config default and succeeds after capturing current failures", async () => {
    const { deps, io, run } = setup();
    deps.analyzeProject.mockResolvedValueOnce(report);
    expect(await run(["baseline", "--root", "/project"])).toBe(0);
    expect(deps.createBaseline).toHaveBeenCalledWith(report, 30);
    expect(deps.writeBaseline).toHaveBeenCalledWith("/project/config/baseline.json", baseline);
    expect(io.stdout).toHaveBeenCalledWith("Wrote baseline to /project/config/baseline.json\n");
  });

  it("writes a static baseline with the active complexity limit and an explicit destination", async () => {
    const { deps, io, run } = setup();
    const staticReport: AnalyzeReport = { ...report, mode: "static", coverageFiles: [] };
    deps.analyzeProject.mockResolvedValueOnce(staticReport);
    expect(await run(["baseline", "--root", "/project", "--no-coverage", "--out", "custom.json", "--quiet"])).toBe(0);
    expect(deps.createBaseline).toHaveBeenCalledWith(staticReport, 15);
    expect(deps.writeBaseline).toHaveBeenCalledWith("/project/custom.json", baseline);
    expect(io.stdout).not.toHaveBeenCalled();
  });

  it("uses baseline results for both the output and exit code", async () => {
    const { deps, io, run } = setup();
    deps.analyzeProject.mockResolvedValueOnce(report);
    const stale = { id: "src/old.ts::old", reason: "stale-baseline-entry", limit: 32 } as const;
    deps.applyBaselineToReport.mockReturnValueOnce({
      ...report,
      violations: [stale],
      baseline: { violations: [stale], stale: [stale.id], tightenable: [] },
    });
    expect(await run([
      "--root", "/project", "--coverage", "coverage/lcov.info", "--baseline", "saved.json",
      "--strict-baseline", "--max-score", "32", "--format", "json",
    ])).toBe(1);
    expect(deps.readBaseline).toHaveBeenCalledWith("/project/saved.json");
    expect(deps.applyBaselineToReport).toHaveBeenCalledWith(report, baseline, {
      tolerance: 1.5, strict: true, maxScore: 32, checkedOnly: false,
    });
    expect(JSON.parse(io.stdout.mock.calls[0][0]).violations).toEqual([stale]);
  });

  it("reports the effective coverage threshold stored in a baseline", async () => {
    const { deps, run } = setup();
    deps.readBaseline.mockResolvedValueOnce({ ...baseline, maxScore: 50 });
    expect(await run(["--coverage", "coverage/lcov.info", "--baseline", "saved.json"])).toBe(0);
    expect(deps.analyzeProject).toHaveBeenCalledWith(expect.objectContaining({ thresholds: { maxScore: 50 } }));
  });

  it.each([["--changed", "HEAD"], ["src"]])("checks only examined units with a partial baseline audit %j", async (...args) => {
    const { deps, run } = setup();
    deps.analyzeProject.mockResolvedValueOnce(report);
    expect(await run([...args, "--baseline", "saved.json"])).toBe(0);
    expect(deps.applyBaselineToReport).toHaveBeenCalledWith(report, baseline, {
      tolerance: 1.5, strict: false, maxScore: undefined, checkedOnly: true,
    });
  });

  it("dispatches calibration samples through the injected scored-unit analyzer", async () => {
    const { deps, io, run } = setup();
    expect(await run(["calibrate", "sample", "src", "--root", "/project", "--seed", "42", "--out-dir", "round"])).toBe(0);
    expect(deps.runCalibrateSample).toHaveBeenCalledWith(expect.objectContaining({
      root: "/project", paths: ["src"], config, seed: 42, outDir: "round",
    }), deps.analyzeProject);
    expect(io.stdout).toHaveBeenCalledWith("Wrote /project/round/sample.json\nWrote /project/round/blind-ranking.html\n");
  });

  it("outputs calibration analysis as text or JSON", async () => {
    const { deps, io, run } = setup();
    const flags = ["calibrate", "analyze", "--sample", "sample.json", "--ratings", "ratings.json", "--compare", "old.json", "--top", "7"];
    expect(await run(flags)).toBe(0);
    expect(deps.runCalibrateAnalyze).toHaveBeenCalledWith({
      rounds: [{ sample: "sample.json", ratings: ["ratings.json"] }], compare: ["old.json"], top: 7,
    });
    expect(io.stdout).toHaveBeenLastCalledWith("Candidate Spearman: 0.6\n");
    expect(await run([...flags, "--format", "json"])).toBe(0);
    expect(JSON.parse(io.stdout.mock.calls[1][0])).toEqual(calibrationResult);
    expect(deps.formatCalibrationAnalysis).toHaveBeenCalledTimes(1);
  });

  it("prints help and version without loading config or analyzing", async () => {
    const { deps, io, run } = setup();
    expect(await run(["-v"])).toBe(0);
    expect(io.stdout).toHaveBeenLastCalledWith("0.1.0\n");
    expect(await run(["--help"])).toBe(0);
    expect(io.stdout).toHaveBeenLastCalledWith(expect.stringContaining("--changed [ref]"));
    expect(await run(["calibrate", "analyze", "-h"])).toBe(0);
    expect(io.stdout).toHaveBeenLastCalledWith(expect.stringContaining("calibrate analyze --sample"));
    expect(deps.loadConfig).not.toHaveBeenCalled();
    expect(deps.analyzeProject).not.toHaveBeenCalled();
  });

  it("returns 2 for a usage error", async () => {
    const { deps, io, run } = setup();
    expect(await run(["--unknown"])).toBe(2);
    expect(io.stderr).toHaveBeenCalledWith("crapload: Unknown option --unknown\n");
    expect(io.stdout).not.toHaveBeenCalled();
    expect(deps.analyzeProject).not.toHaveBeenCalled();
  });

  it.each([
    { method: "loadConfig", argv: [], message: "Invalid crapload config" },
    { method: "loadCoverage", argv: ["--coverage", "missing.json"], message: "missing explicit coverage" },
    { method: "getChangedFiles", argv: ["--changed", "missing-ref"], message: "git diff failed" },
    { method: "readBaseline", argv: ["--baseline", "missing.json"], message: "missing baseline file" },
    { method: "runCalibrateSample", argv: ["calibrate", "sample", "--exclude-sample", "missing.json"], message: "missing excluded sample file" },
    { method: "runCalibrateAnalyze", argv: ["calibrate", "analyze", "--sample", "missing.json", "--ratings", "ratings.json"], message: "missing sample file" },
  ] as const)("returns 2 and writes stderr for a failure from $method", async ({ method, argv, message }) => {
    const { deps, io, run } = setup();
    deps[method].mockRejectedValueOnce(new Error(message));
    expect(await run([...argv])).toBe(2);
    expect(io.stderr).toHaveBeenCalledWith(`crapload: ${message}\n`);
    expect(io.stdout).not.toHaveBeenCalled();
  });
});
