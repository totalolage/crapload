import { posix } from "node:path";
import { computeUnitCoverage } from "../coverage/index.js";
import type { AnalyzeOptions, AnalyzeReport, FileCoverage, ResolvedConfig, SkippedItem, UnitResult } from "../types.js";
import { upwardCallees } from "./ordering.js";
import { parseSource } from "./parser.js";
import { analyzeProjectFiles } from "./project.js";
import { scoreUnit } from "./score.js";
import { measureUnit, UnsupportedStatementError } from "./statements.js";
import { functionBodySpans, lineOf, topLevelUnits, unitCyclomatic } from "./units.js";

export interface FileAnalysis {
  results: UnitResult[];
  skipped: SkippedItem[];
}

/** Analyze a source file whose path is relative to the repository root. */
export function analyzeFile(
  filePath: string,
  sourceText: string,
  config: ResolvedConfig,
  fileCoverage?: FileCoverage,
): FileAnalysis {
  const path = posix.normalize(filePath.replaceAll("\\", "/"));
  const { source, checker } = parseSource(path, sourceText);
  const units = topLevelUnits(path, source, checker, config);
  const order = upwardCallees(units, source, checker);
  const skipped: SkippedItem[] = [];
  const results: UnitResult[] = [];
  for (const unit of units) {
    let measured: ReturnType<typeof measureUnit>;
    try {
      measured = measureUnit(unit.body, source, checker, config);
    } catch (error) {
      if (!(error instanceof UnsupportedStatementError)) throw error;
      skipped.push({ path, line: error.line, reason: error.message });
      continue;
    }
    for (const item of measured.skipped) skipped.push({ path, ...item });

    const line = lineOf(source, unit.start);
    const endLine = lineOf(source, Math.max(unit.start, unit.declaration.getEnd() - 1));
    const coverage = fileCoverage
      ? computeUnitCoverage(fileCoverage, functionBodySpans(unit, source), source.getLineStarts())
      : null;
    results.push(scoreUnit({
      id: unit.id, name: unit.name, path, line, endLine, lines: endLine - line + 1,
      ...unitCyclomatic(unit), coverage, rawComplexity: measured.complexity, upward: order.get(unit) ?? [],
      statements: measured.statements, variables: measured.variables,
    }, config));
  }
  return { results, skipped };
}

export function analyzeProject(options?: AnalyzeOptions): Promise<AnalyzeReport> {
  return analyzeProjectFiles(analyzeFile, options);
}
