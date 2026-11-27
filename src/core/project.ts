import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { loadConfig } from "../config.js";
import type {
  AnalyzeOptions,
  AnalyzeReport,
  DistributionSummary,
  FileCoverage,
  LineRange,
  ResolvedConfig,
  SkippedItem,
  UnitResult,
  Violation,
} from "../types.js";
import { discoverFiles, normalizeChangedFiles } from "./discover.js";

export type AnalyzeFile = (
  filePath: string,
  sourceText: string,
  config: ResolvedConfig,
  fileCoverage?: FileCoverage,
) => { results: UnitResult[]; skipped: SkippedItem[] };

function overlaps(unit: UnitResult, ranges: readonly LineRange[]): boolean {
  return ranges.some((range) => range.startLine <= unit.endLine && unit.line <= range.endLine);
}

export async function analyzeProjectFiles(
  analyzeFile: AnalyzeFile,
  options: AnalyzeOptions = {},
): Promise<AnalyzeReport> {
  const root = resolve(options.root ?? process.cwd());
  const config = options.config ?? await loadConfig(root);
  const { coverage } = options;
  const changed = options.changed && normalizeChangedFiles(root, options.changed);
  const paths = await discoverFiles(root, config, options.paths, changed);
  const mode = coverage === undefined ? "static" : "crap";
  const thresholds = {
    maxScore: options.thresholds?.maxScore ?? config.thresholds.maxScore,
    maxComplexity: options.thresholds?.maxComplexity ?? config.thresholds.maxComplexity,
  };
  const limit = mode === "crap" ? thresholds.maxScore : thresholds.maxComplexity;
  const reason = mode === "crap" ? "exceeds-max-score" : "exceeds-max-complexity";
  const results: UnitResult[] = [];
  const skipped: SkippedItem[] = [];
  const violations: Violation[] = [];
  const distribution: DistributionSummary = { max: 0, atLeast10: 0, atLeast30: 0, atLeast100: 0 };

  for (const path of paths) {
    const source = await readFile(resolve(root, path), "utf8");
    const fileCoverage = coverage && (coverage.data.get(path) ?? { lines: [] });
    const analyzed = analyzeFile(path, source, config, fileCoverage);
    const ranges = changed?.get(path);
    for (const unit of analyzed.results) {
      if (changed && !overlaps(unit, ranges ?? [])) continue;
      results.push(unit);
      if (unit.score > limit) violations.push({ id: unit.id, reason, score: unit.score, limit });
      distribution.max = Math.max(distribution.max, unit.score);
      if (unit.score >= 10) distribution.atLeast10++;
      if (unit.score >= 30) distribution.atLeast30++;
      if (unit.score >= 100) distribution.atLeast100++;
    }
    for (const item of analyzed.skipped) skipped.push(item);
  }

  return {
    schemaVersion: 1,
    mode,
    root,
    coverageFiles: [...(coverage?.files ?? [])],
    calibrationFactor: config.calibrationFactor,
    summary: {
      analyzed: results.length,
      skipped: skipped.length,
      passed: violations.length === 0,
      violations: violations.length,
      thresholds,
      distribution,
    },
    violations,
    results,
    skipped,
  };
}
