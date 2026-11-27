import { resolve } from "node:path";
import type { loadConfig } from "../config.js";
import { formatReport } from "../formatters/index.js";
import type {
  AnalyzeOptions,
  AnalyzeReport,
  BaselineFile,
  CalibrateAnalysisResult,
  CalibrateAnalyzeOptions,
  CalibrateSampleFile,
  CalibrateSampleOptions,
  ChangedFilesMap,
  LoadedCoverage,
} from "../types.js";
import { parseCliArgs } from "./args.js";
import type { ParsedCliCommand } from "./args.js";
import { cliHelp } from "./help.js";

type ScoringCommand = Extract<ParsedCliCommand, { command: "analyze" | "baseline" }>;

export interface CliDeps {
  loadConfig: typeof loadConfig;
  analyzeProject(options?: AnalyzeOptions): Promise<AnalyzeReport>;
  loadCoverage(files: readonly string[], root: string): Promise<LoadedCoverage>;
  discoverDefaultCoverageFile(root: string): Promise<string | undefined>;
  getChangedFiles(root: string, ref?: string): Promise<ChangedFilesMap>;
  createBaseline(report: AnalyzeReport, maxScore: number): BaselineFile;
  readBaseline(file: string): Promise<BaselineFile>;
  writeBaseline(file: string, baseline: BaselineFile): Promise<void>;
  applyBaselineToReport(report: AnalyzeReport, baseline: BaselineFile, options?: {
    tolerance?: number;
    strict?: boolean;
    maxScore?: number;
    checkedOnly?: boolean;
  }): AnalyzeReport;
  runCalibrateSample(
    options: CalibrateSampleOptions,
    analyzeUnits: (options: Pick<AnalyzeOptions, "paths" | "config"> & { root: string }) => Promise<AnalyzeReport>,
  ): Promise<{ sample: CalibrateSampleFile; samplePath: string; htmlPath: string }>;
  runCalibrateAnalyze(options: CalibrateAnalyzeOptions): Promise<CalibrateAnalysisResult>;
  formatCalibrationAnalysis(result: CalibrateAnalysisResult): string;
  version: string;
}

export interface CliIo {
  stdout(text: string): void;
  stderr(text: string): void;
}

const processIo: CliIo = {
  stdout: (text) => { process.stdout.write(text); },
  stderr: (text) => { process.stderr.write(text); },
};

function print(io: CliIo, output: string): void {
  if (output) io.stdout(output.endsWith("\n") ? output : output + "\n");
}

async function findCoverage(command: ScoringCommand, root: string, deps: CliDeps): Promise<LoadedCoverage | undefined> {
  if (command.noCoverage) return;
  if (command.coverage.length) return deps.loadCoverage(command.coverage, root);
  const defaultCoverage = await deps.discoverDefaultCoverageFile(root);
  if (defaultCoverage !== undefined) return deps.loadCoverage([defaultCoverage], root);
}

async function runScoring(command: ScoringCommand, deps: CliDeps, io: CliIo): Promise<number> {
  const root = resolve(command.root ?? process.cwd());
  const config = await deps.loadConfig(root, command.configFile);
  const coverage = await findCoverage(command, root, deps);
  const changed = command.command === "analyze" && command.changed !== undefined
    ? await deps.getChangedFiles(root, command.changed)
    : undefined;
  const baseline = command.command === "analyze" && command.baseline !== undefined
    ? await deps.readBaseline(resolve(root, command.baseline))
    : undefined;
  const thresholds = coverage !== undefined && baseline !== undefined && command.thresholds.maxScore === undefined
    ? { ...command.thresholds, maxScore: baseline.maxScore }
    : command.thresholds;
  const report = await deps.analyzeProject({
    root,
    config,
    paths: command.paths,
    thresholds,
    coverage,
    changed,
  });

  if (command.command === "baseline") {
    const { maxScore, maxComplexity } = report.summary.thresholds;
    const nextBaseline = deps.createBaseline(report, report.mode === "crap" ? maxScore : maxComplexity);
    const file = resolve(root, command.out ?? config.baseline.file);
    await deps.writeBaseline(file, nextBaseline);
    if (!command.quiet) print(io, `Wrote baseline to ${file}`);
    return 0;
  }

  const checked = baseline === undefined ? report : deps.applyBaselineToReport(report, baseline, {
    tolerance: config.baseline.tolerance,
    strict: command.strictBaseline,
    maxScore: report.mode === "crap" ? command.thresholds.maxScore : command.thresholds.maxComplexity,
    checkedOnly: changed !== undefined || command.paths.length > 0,
  });
  print(io, formatReport(checked, command.format, command.options));
  return checked.summary.passed ? 0 : 1;
}

export async function runCli(argv: readonly string[], deps: CliDeps, io: CliIo = processIo): Promise<number> {
  try {
    const parsed = parseCliArgs(argv);
    switch (parsed.command) {
      case "help":
        print(io, cliHelp(parsed.topic));
        return 0;
      case "version":
        print(io, deps.version);
        return 0;
      case "analyze":
      case "baseline":
        return await runScoring(parsed, deps, io);
      case "calibrate sample": {
        const { command, configFile, ...options } = parsed;
        const root = resolve(options.root ?? process.cwd());
        const config = await deps.loadConfig(root, configFile);
        const { samplePath, htmlPath } = await deps.runCalibrateSample({ ...options, root, config }, deps.analyzeProject);
        print(io, `Wrote ${samplePath}\nWrote ${htmlPath}`);
        return 0;
      }
      case "calibrate analyze": {
        const { rounds, compare, top, format } = parsed;
        const result = await deps.runCalibrateAnalyze({ rounds, compare, top });
        print(io, format === "json" ? JSON.stringify(result, null, 2) : deps.formatCalibrationAnalysis(result));
        return 0;
      }
    }
  } catch (error) {
    io.stderr(`crapload: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
}
