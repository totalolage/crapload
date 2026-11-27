import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

import type {
  CalibrateAnalysisResult,
  CalibrateAnalyzeOptions,
  CalibrateRatingItem,
  CalibrateRatingsFile,
  CalibrateSampleFile,
  CalibrateSampleItem,
  ComponentDiagnostic,
  DisagreementItem,
  StatementMeasure,
  VariablePenalty,
} from "../types.js";

export interface CalibrationRoundData {
  sample: string;
  sampleData: CalibrateSampleFile;
  ratings: readonly CalibrateRatingsFile[];
}

type CompareMaps = ReadonlyMap<string, ReadonlyMap<string, number>>;

interface RatedUnit {
  unit: CalibrateSampleItem;
  rating: number;
}

const statementComponents = ["operations", "nesting", "paths", "conditions"] as const;
const components = [...statementComponents, "variables"] as const;

function mean(values: readonly number[]): number {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

export function averageRanks(values: readonly number[]): number[] {
  const order = values.map((value, index) => ({ value, index }));
  order.sort((a, b) => a.value - b.value);

  const ranks = new Array<number>(values.length);
  for (let start = 0; start < order.length;) {
    let end = start + 1;
    while (end < order.length && order[end].value === order[start].value) {
      end++;
    }
    const rank = (start + 1 + end) / 2;
    for (let i = start; i < end; i++) {
      ranks[order[i].index] = rank;
    }
    start = end;
  }
  return ranks;
}

export function spearmanCorrelation(xs: readonly number[], ys: readonly number[]): number | null {
  if (xs.length !== ys.length) {
    throw new RangeError("Spearman correlation requires paired values");
  }
  if (xs.length < 2) return null;

  const xRanks = averageRanks(xs);
  const yRanks = averageRanks(ys);
  const midpoint = (xs.length + 1) / 2;
  let covariance = 0;
  let xVariance = 0;
  let yVariance = 0;
  for (let i = 0; i < xRanks.length; i++) {
    const x = xRanks[i] - midpoint;
    const y = yRanks[i] - midpoint;
    covariance += x * y;
    xVariance += x * x;
    yVariance += y * y;
  }
  if (xVariance === 0 || yVariance === 0) return null;
  return covariance / Math.sqrt(xVariance * yVariance);
}

export function calibrationRoundId(sample: CalibrateSampleFile): string {
  const identity = JSON.stringify([sample.seed, sample.items.map(({ id, line, endLine, statements }) => (
    [id, line, endLine, statements.map(({ text }) => text)]
  ))]);
  return createHash("sha256").update(identity).digest("hex").slice(0, 24);
}

function resolveRound({ sample, sampleData, ratings }: CalibrationRoundData) {
  const roundId = calibrationRoundId(sampleData);
  const stableIds = new Set(sampleData.items.map(({ id }) => id));
  if (stableIds.size !== sampleData.items.length) {
    throw new Error(`Duplicate unit ID in calibration sample ${sample}`);
  }
  const opaqueIds = new Map(
    sampleData.items.map(({ id }, index) => [`item-${roundId}-${index + 1}`, id]),
  );

  const byRater = ratings.map((file, index) => {
    const name = file.rater || `Rater ${index + 1}`;
    const values = new Map<string, number>();
    for (const { id, rating } of file.ratings) {
      const stableId = opaqueIds.get(id) ?? (stableIds.has(id) ? id : undefined);
      if (stableId === undefined) {
        throw new Error(`Unknown rating ID "${id}" from ${name} for sample ${sample}`);
      }
      if (values.has(stableId)) {
        throw new Error(`Duplicate rating for "${stableId}" from ${name} in sample ${sample}`);
      }
      values.set(stableId, rating);
    }
    return { name, values };
  });

  const observations: { unit: CalibrateSampleItem; values: number[] }[] = [];
  for (const unit of sampleData.items) {
    const values = byRater.flatMap((rater) => {
      const rating = rater.values.get(unit.id);
      return rating === undefined ? [] : [rating];
    });
    if (values.length > 0) observations.push({ unit, values });
  }

  const agreement: CalibrateAnalysisResult["rounds"][number]["agreement"] = [];
  for (const [index, left] of byRater.entries()) {
    for (const right of byRater.slice(index + 1)) {
      const xs: number[] = [];
      const ys: number[] = [];
      for (const [id, rating] of left.values) {
        const other = right.values.get(id);
        if (other === undefined) continue;
        xs.push(rating);
        ys.push(other);
      }
      agreement.push({ raters: [left.name, right.name], correlation: spearmanCorrelation(xs, ys) });
    }
  }

  return { observations, agreement };
}

function correlations(rows: readonly RatedUnit[], compares: CompareMaps): CalibrateAnalysisResult["correlations"] {
  const ratings = rows.map(({ rating }) => rating);
  const comparisons = Array.from(compares, ([label, scores]) => {
    const baseline: number[] = [];
    const alignedRatings: number[] = [];
    for (const { unit, rating } of rows) {
      const score = scores.get(unit.id);
      if (score === undefined) continue;
      baseline.push(score);
      alignedRatings.push(rating);
    }
    return [label, spearmanCorrelation(baseline, alignedRatings)] as const;
  });

  return {
    score: spearmanCorrelation(rows.map(({ unit }) => unit.score), ratings),
    lines: spearmanCorrelation(rows.map(({ unit }) => unit.lines), ratings),
    cyclomatic: spearmanCorrelation(rows.map(({ unit }) => unit.cyclomatic), ratings),
    comparisons: Object.fromEntries(comparisons),
  };
}

function componentDiagnostics(rows: readonly RatedUnit[]): ComponentDiagnostic[] {
  const ratings = rows.map(({ rating }) => rating);
  return components.map((component) => ({
    component,
    correlation: spearmanCorrelation(rows.map(({ unit }) => unit.sources[component]), ratings),
    withoutComponent: spearmanCorrelation(
      rows.map(({ unit }) => unit.score - unit.sources[component]),
      ratings,
    ),
  }));
}

function rankDisagreements(rows: readonly RatedUnit[]): DisagreementItem[] {
  const scoreRanks = averageRanks(rows.map(({ unit }) => unit.score));
  const ratingRanks = averageRanks(rows.map(({ rating }) => rating));

  return rows.map(({ unit, rating }, index) => ({
    unit,
    rating,
    scoreRank: scoreRanks[index],
    ratingRank: ratingRanks[index],
    rankGap: scoreRanks[index] - ratingRanks[index],
  }));
}

function bucketStats(rows: readonly DisagreementItem[]): CalibrateAnalysisResult["buckets"] {
  const buckets = new Map<string, DisagreementItem[]>();
  for (const row of rows) {
    const { bucket } = row.unit;
    if (!bucket) continue;
    const entries = buckets.get(bucket) ?? [];
    entries.push(row);
    buckets.set(bucket, entries);
  }
  return Array.from(buckets, ([bucket, entries]) => ({
    bucket,
    count: entries.length,
    meanRating: mean(entries.map(({ rating }) => rating)),
    meanScore: mean(entries.map(({ unit }) => unit.score)),
    meanRankGap: mean(entries.map(({ rankGap }) => rankGap)),
  }));
}

export function analyzeCalibrationData(
  roundsData: readonly CalibrationRoundData[],
  compareMaps: CompareMaps = new Map(),
  topDisagreements = 5,
): CalibrateAnalysisResult {
  if (!Number.isInteger(topDisagreements) || topDisagreements < 0) {
    throw new RangeError("Calibration disagreement limit must be a non-negative integer");
  }

  const combined = new Map<string, { unit: CalibrateSampleItem; values: number[] }>();
  const rounds = roundsData.map((data) => {
    const { observations, agreement } = resolveRound(data);
    const rows = observations.map(({ unit, values }) => ({ unit, rating: mean(values) }));
    for (const { unit, values } of observations) {
      const { id, line, endLine, lines, score, rawComplexity, cyclomatic, bucket, sources, statements } = unit;
      // Pool ratings only when both entries describe the same scoring snapshot.
      const key = JSON.stringify([
        data.sampleData.root, id, line, endLine, lines, score, rawComplexity, cyclomatic, bucket,
        components.map((component) => sources[component]), statements.map(({ text }) => text),
      ]);
      const prior = combined.get(key);
      if (prior === undefined) {
        combined.set(key, { unit, values: [...values] });
      } else {
        for (const value of values) prior.values.push(value);
      }
    }
    return { sample: data.sample, correlations: correlations(rows, compareMaps), agreement };
  });
  const rows = Array.from(combined.values(), ({ unit, values }) => ({ unit, rating: mean(values) }));
  const gaps = rankDisagreements(rows);
  const positive = gaps.filter(({ rankGap }) => rankGap > 0)
    .sort((a, b) => b.rankGap - a.rankGap).slice(0, topDisagreements);
  const negative = gaps.filter(({ rankGap }) => rankGap < 0)
    .sort((a, b) => a.rankGap - b.rankGap).slice(0, topDisagreements);

  return {
    correlations: correlations(rows, compareMaps),
    rounds,
    components: componentDiagnostics(rows),
    buckets: bucketStats(gaps),
    disagreements: [...positive, ...negative],
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function hasNumbers(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return keys.every((key) => isNumber(value[key]));
}

function isStatement(value: unknown): value is StatementMeasure {
  return isObject(value)
    && typeof value.kind === "string"
    && typeof value.text === "string"
    && hasNumbers(value, ["line", "penalty", "operations", "nested", "depth", "paths", "cost"])
    && isObject(value.parts) && hasNumbers(value.parts, statementComponents)
    && isObject(value.counts) && hasNumbers(value.counts, ["and", "or", "nullish", "not", "neq"]);
}

function isVariable(value: unknown): value is VariablePenalty {
  return isObject(value)
    && typeof value.name === "string"
    && hasNumbers(value, ["declarationLine", "lastUseLine", "distance", "penalty"]);
}

function isSampleItem(value: unknown): value is CalibrateSampleItem {
  return isObject(value)
    && typeof value.id === "string" && value.id.length > 0
    && typeof value.name === "string"
    && typeof value.path === "string"
    && typeof value.bucket === "string"
    && hasNumbers(value, ["line", "endLine", "lines", "score", "rawComplexity", "cyclomatic"])
    && isObject(value.sources) && hasNumbers(value.sources, [...components, "ordering", "baseline"])
    && (value.sources.untested === undefined || isNumber(value.sources.untested))
    && Array.isArray(value.statements) && value.statements.every(isStatement)
    && Array.isArray(value.variables) && value.variables.every(isVariable);
}

function isRating(value: unknown): value is CalibrateRatingItem {
  return isObject(value)
    && typeof value.id === "string" && value.id.length > 0
    && isNumber(value.rating) && Number.isInteger(value.rating)
    && value.rating >= 1 && value.rating <= 5;
}

async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Cannot read calibration JSON from ${path}: ${message}`, { cause: error });
  }
}

async function readSample(path: string): Promise<CalibrateSampleFile> {
  const value = await readJson(path);
  if (!isObject(value) || value.schemaVersion !== 1 || typeof value.root !== "string"
    || !isNumber(value.seed) || !isNumber(value.calibrationFactor) || !Array.isArray(value.items)) {
    throw new Error(`Invalid calibration sample: ${path}`);
  }

  const items: CalibrateSampleItem[] = [];
  for (const [index, item] of value.items.entries()) {
    const normalized = isObject(item) && item.bucket === undefined ? { ...item, bucket: "" } : item;
    if (!isSampleItem(normalized)) {
      throw new Error(`Invalid calibration sample item ${index + 1}: ${path}`);
    }
    items.push(normalized);
  }
  return { schemaVersion: 1, root: value.root, seed: value.seed, calibrationFactor: value.calibrationFactor, items };
}

async function readRatings(path: string): Promise<CalibrateRatingsFile> {
  const value = await readJson(path);
  if (!isObject(value) || value.schemaVersion !== 1 || !Array.isArray(value.ratings)
    || (value.rater !== undefined && typeof value.rater !== "string")) {
    throw new Error(`Invalid calibration ratings: ${path}`);
  }

  const ratings: CalibrateRatingItem[] = [];
  for (const [index, rating] of value.ratings.entries()) {
    if (!isRating(rating)) {
      throw new Error(`Invalid calibration rating ${index + 1}: ${path}`);
    }
    ratings.push(rating);
  }
  return { schemaVersion: 1, rater: value.rater || path, ratings };
}

export async function readCalibrationComparison(path: string): Promise<Map<string, number>> {
  const value = await readJson(path);
  if (!isObject(value) || value.schemaVersion !== 1 || !Array.isArray(value.results)) {
    throw new Error(`Invalid calibration comparison report: ${path}`);
  }
  const scores = new Map<string, number>();
  for (const row of value.results) {
    if (!isObject(row) || typeof row.id !== "string" || row.id.length === 0 || !isNumber(row.score)) {
      throw new Error(`Invalid unit in calibration comparison report: ${path}`);
    }
    if (scores.has(row.id)) {
      throw new Error(`Duplicate unit ID "${row.id}" in calibration comparison report: ${path}`);
    }
    scores.set(row.id, row.score);
  }
  return scores;
}

export async function runCalibrateAnalyze(options: CalibrateAnalyzeOptions): Promise<CalibrateAnalysisResult> {
  if (options.rounds.length === 0 || options.rounds.some(({ ratings }) => ratings.length === 0)) {
    throw new Error("Calibration analysis requires at least one sample and a ratings file for each sample");
  }
  const rounds = await Promise.all(options.rounds.map(async ({ sample, ratings }) => ({
    sample,
    sampleData: await readSample(sample),
    ratings: await Promise.all(ratings.map(readRatings)),
  })));
  const comparePaths = new Set(options.compare);
  const comparisons = await Promise.all(Array.from(comparePaths, async (path) => (
    [path, await readCalibrationComparison(path)] as const
  )));
  return analyzeCalibrationData(rounds, new Map(comparisons), options.top);
}

function formatCorrelation(value: number | null): string {
  return value === null ? "n/a" : value.toFixed(3);
}

function formatCorrelations(values: CalibrateAnalysisResult["correlations"]): string[] {
  return [
    `  Candidate score  ${formatCorrelation(values.score)}`,
    `  Line count       ${formatCorrelation(values.lines)}`,
    `  Cyclomatic       ${formatCorrelation(values.cyclomatic)}`,
    ...Object.entries(values.comparisons).map(([label, value]) => `  Compare ${label}  ${formatCorrelation(value)}`),
  ];
}

function formatDisagreement({ unit, rating, scoreRank, ratingRank, rankGap }: DisagreementItem): string[] {
  const gap = rankGap > 0 ? `+${rankGap}` : String(rankGap);
  const rows = [
    `  ${unit.name}  ${unit.path}:${unit.line}-${unit.endLine}`,
    `    Rank gap ${gap} (score rank ${scoreRank}, rating rank ${ratingRank})`,
    `    Score ${unit.score.toFixed(2)}, mean rating ${rating.toFixed(2)}`,
  ];
  for (const statement of unit.statements) {
    const costs = statementComponents.map((part) => (
      `${part} ${statement.parts[part].toFixed(2)}`
    ));
    rows.push(`    Line ${statement.line} ${statement.kind} | ${costs.join(", ")}`);
    if (statement.text) rows.push(`      ${statement.text}`);
  }
  for (const variable of unit.variables) {
    rows.push(`    Variable ${variable.name}, lines ${variable.declarationLine}-${variable.lastUseLine} | penalty ${variable.penalty.toFixed(2)}`);
  }
  return rows;
}

export function formatCalibrationAnalysis(result: CalibrateAnalysisResult): string {
  const lines = ["Spearman correlation (overall)", ...formatCorrelations(result.correlations)];

  for (const round of result.rounds) {
    lines.push("", `Round ${round.sample}`, ...formatCorrelations(round.correlations));
    for (const { raters, correlation } of round.agreement) {
      lines.push(`  Agreement (${raters[0]} / ${raters[1]})  ${formatCorrelation(correlation)}`);
    }
  }

  lines.push("", "Component diagnostics (Spearman)");
  for (const { component, correlation, withoutComponent } of result.components) {
    lines.push(`  ${component}  ${formatCorrelation(correlation)}  |  score without component ${formatCorrelation(withoutComponent)}`);
  }

  if (result.buckets.length > 0) {
    lines.push("", "Buckets");
    for (const { bucket, count, meanRating, meanScore, meanRankGap } of result.buckets) {
      lines.push(`  ${bucket} (${count})  |  mean rating ${meanRating.toFixed(2)}, mean score ${meanScore.toFixed(2)}, mean rank gap ${meanRankGap.toFixed(2)}`);
    }
  }

  if (result.disagreements.length > 0) {
    lines.push("", "Top rank gaps (score rank minus rating rank)");
    for (const disagreement of result.disagreements) {
      lines.push(...formatDisagreement(disagreement));
    }
  }
  return lines.join("\n");
}
