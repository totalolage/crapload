import type ts from "typescript";
import type {
  CauseItem, ConditionCounts, FileCoverage, FunctionSpan, ResolvedConfig, ScoreSources,
  StatementMeasure, StatementParts, UnitResult,
} from "../types.js";

export type ScoreUnitInput = Omit<UnitResult, "calibratedComplexity" | "ordering" | "score" | "sources" | "causes">;

const CONDITION_OPERATORS = [
  ["and", "&&"], ["or", "||"], ["nullish", "??"], ["not", "!"], ["neq", "!=="],
] as const satisfies ReadonlyArray<readonly [keyof ConditionCounts, string]>;

const STATEMENT_FIXES = {
  conditions: "Name the parts of the condition or split it into separate checks.",
  nesting: "Reduce nesting, for example with an early return or by extracting the block.",
  paths: "Let earlier branches return so fewer paths merge before this line.",
  operations: "Split the statement or move part of it into a named function.",
} satisfies Record<keyof StatementParts, string>;

const STATEMENT_PARTS: readonly (keyof StatementParts)[] = ["operations", "nesting", "paths", "conditions"];

export function calibratedComplexity(rawComplexity: number, factor: number): number {
  return 1 + factor * Math.max(0, rawComplexity - 1);
}

export function estimateCalibrationFactor(
  results: readonly Pick<UnitResult, "cyclomatic" | "rawComplexity">[],
): number {
  let cyclomatic = 0;
  let raw = 0;
  for (const result of results) {
    cyclomatic += Math.max(0, result.cyclomatic - 1);
    raw += Math.max(0, result.rawComplexity - 1);
  }
  return raw === 0 ? 1 : cyclomatic / raw;
}

function statementCause(statement: StatementMeasure, factor: number): CauseItem {
  const facts: string[] = [];
  if (statement.operations) {
    facts.push(`${statement.operations} operation${statement.operations === 1 ? "" : "s"}`);
  }
  if (statement.penalty) {
    const active = CONDITION_OPERATORS.filter(([key]) => statement.counts[key]);
    const count = active.reduce((total, [key]) => total + statement.counts[key], 0);
    const operators = active.map(([key, sign]) => `${statement.counts[key]} ${sign}`).join(", ");
    facts.push(`condition ${count === 1 ? "uses" : "combines"} ${operators} (+${statement.penalty})`);
  }
  if (statement.depth) facts.push(`nested ${statement.depth} deep`);
  if (statement.nested) facts.push(`ternary branches add ${statement.nested}`);
  if (statement.paths > 1) {
    const lowerBound = statement.paths === Number.MAX_VALUE ? "at least " : "";
    facts.push(`reached by ${lowerBound}${statement.paths} paths`);
  }

  const largest = STATEMENT_PARTS.reduce((best, key) =>
    statement.parts[key] >= statement.parts[best] ? key : best);
  const summary = facts.join("; ") || "Statement";
  return {
    source: largest, points: factor * statement.cost, line: statement.line, code: statement.text,
    message: `${summary[0].toUpperCase()}${summary.slice(1)}.`,
    fix: STATEMENT_FIXES[largest],
  };
}

function untestedPoints(complexity: number, coverage: number): number {
  if (coverage === 100) return 0;
  const uncovered = 1 - coverage / 100;
  const squared = complexity ** 2;
  if (Number.isFinite(squared)) return squared * uncovered ** 3;
  // Scale before squaring when partial coverage keeps the final term in range.
  return (complexity * uncovered ** 1.5) ** 2;
}

export function scoreUnit(item: ScoreUnitInput, config: ResolvedConfig): UnitResult {
  const factor = config.calibrationFactor;
  const complexity = calibratedComplexity(item.rawComplexity, factor);
  const ordering = config.weights.ordering * item.upward.length;
  const untested = item.coverage === null ? undefined : untestedPoints(complexity, item.coverage);
  const score = (untested ?? 0) + complexity + ordering;
  if (!Number.isFinite(score)) throw new RangeError(`Score exceeds the numeric range for ${item.id}`);
  const raw: StatementParts = { operations: 0, conditions: 0, nesting: 0, paths: 0 };
  for (const { parts } of item.statements) {
    for (const key of STATEMENT_PARTS) raw[key] += parts[key];
  }
  const scaledRaw = factor * item.rawComplexity;
  const baseline = Number.isFinite(scaledRaw)
    ? complexity - scaledRaw
    : 1 - factor * Math.min(1, item.rawComplexity);
  const sources: ScoreSources = {
    // Apply the baseline first so a negative offset can balance very large positive parts.
    baseline,
    ...(untested === undefined ? {} : { untested }),
    ordering,
    operations: factor * raw.operations,
    conditions: factor * raw.conditions,
    nesting: factor * raw.nesting,
    paths: factor * raw.paths,
    variables: factor * item.variables.reduce((sum, variable) => sum + variable.penalty, 0),
  };

  const causes: CauseItem[] = [];
  if (untested && item.coverage !== null) {
    causes.push({
      source: "untested", points: untested, line: item.line,
      message: `Coverage is ${Math.round(item.coverage)}%.`,
      fix: "Cover the remaining code; at full coverage this part is 0. Lower complexity also shrinks it.",
    });
  }
  if (ordering) {
    const count = item.upward.length === 1 ? "a function" : `${item.upward.length} functions`;
    const names = item.upward.map(({ name, line }) => `${name} (line ${line})`).join(", ");
    causes.push({
      source: "ordering", points: ordering, line: item.line,
      message: `Uses ${count} declared above it: ${names}.`,
      fix: "Move this function above them, or move them below it.",
    });
  }
  for (const statement of item.statements) {
    if (statement.cost) causes.push(statementCause(statement, factor));
  }
  for (const variable of item.variables) {
    if (!variable.penalty) continue;
    causes.push({
      source: "variables", points: factor * variable.penalty, line: variable.declarationLine,
      message: `${variable.name} is declared here and last used at line ${variable.lastUseLine}, ${variable.distance + 1} statements later.`,
      fix: "Declare it closer to where it is used.",
    });
  }
  const sourceValues = Object.values(sources);
  if (!sourceValues.every(Number.isFinite) || causes.some(({ points }) => !Number.isFinite(points))) {
    throw new RangeError(`Score breakdown exceeds the numeric range for ${item.id}`);
  }
  const sourceTotal = sourceValues.reduce((sum, points) => sum + points, 0);
  // Allow floating-point rounding, but reject material precision loss from cancelling large terms.
  if (!Number.isFinite(sourceTotal) || Math.abs(sourceTotal - score) > score * 1e-9) {
    throw new RangeError(`Score breakdown loses precision for ${item.id}`);
  }
  causes.sort((left, right) => right.points - left.points);

  return {
    ...item, calibratedComplexity: complexity, ordering, score,
    sources, causes,
  };
}

/** Count each instrumented statement or line once, even when function ranges overlap. */
export function computeUnitCoverageFromFile(
  source: ts.SourceFile,
  spans: readonly FunctionSpan[],
  coverage: FileCoverage,
): number {
  let total = 0;
  let covered = 0;
  if (coverage.statements && (coverage.statements.length || !coverage.lines)) {
    const starts = source.getLineStarts();
    for (const { line, column, hits } of coverage.statements) {
      if (line < 1 || line > starts.length || column < 0) continue;
      const end = line < starts.length ? starts[line] - 1 : source.text.length;
      const position = Math.min(starts[line - 1] + column, end);
      if (!spans.some((span) => position >= span.start && position < span.end)) continue;
      total++;
      if (hits > 0) covered++;
    }
  } else {
    for (const { line, hits } of coverage.lines ?? []) {
      if (!spans.some(({ startLine, endLine }) => line >= startLine && line <= endLine)) continue;
      total++;
      if (hits > 0) covered++;
    }
  }
  return total ? 100 * covered / total : 100;
}
