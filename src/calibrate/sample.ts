import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, chmod, copyFile, lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { DEFAULT_CONFIG } from "../config.js";
import type {
  AnalyzeReport,
  CalibrateSampleFile,
  CalibrateSampleItem,
  CalibrateSampleOptions,
  ResolvedConfig,
  UnitResult,
} from "../types.js";
import { averageRanks, calibrationRoundId, readCalibrationComparison } from "./analyze.js";
import { highlightClassMemberToHtml, highlightTypeScriptToHtml } from "./highlight.js";
import { renderBlindRankingHtml } from "./template.js";

const DEFAULT_MAX_LINES = 120;
const UPPER_TAIL_MAX_LINES = 170;
const STRESS_BUCKETS = ["high-state", "declarative", "upper-tail"] as const;

type StressBucket = (typeof STRESS_BUCKETS)[number];
type SampleOptions = CalibrateSampleOptions & {
  baselineScores?: ReadonlyMap<string, number>;
  excludedIds?: ReadonlySet<string>;
};

interface SamplePool {
  bucket: string;
  units: UnitResult[];
}

function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), state | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 0x100000000;
  };
}

function shuffle<T>(values: T[], random: () => number): T[] {
  for (let i = values.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [values[i], values[j]] = [values[j]!, values[i]!];
  }
  return values;
}

function percentile(values: readonly number[], fraction: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * fraction) - 1] ?? 0;
}

function stratifiedPools(
  units: readonly UnitResult[],
  count: number,
  random: () => number,
  metric: "rawComplexity" | "score",
): SamplePool[] {
  const logValues = units.map((unit) => Math.log2(Math.max(1, unit[metric])));
  const upperBound = percentile(logValues, 0.99);
  const bandCount = Math.min(6, count);
  const bands = Array.from({ length: bandCount }, (_, i): SamplePool => ({ bucket: `band-${i + 1}`, units: [] }));

  units.forEach((unit, i) => {
    const value = logValues[i]!;
    const ratio = upperBound > 0 ? value / upperBound : Number(value > 0);
    const band = Math.min(bandCount - 1, Math.floor(ratio * bandCount));
    bands[band]!.units.push(unit);
  });
  for (const band of bands) shuffle(band.units, random);
  return shuffle(bands, random);
}

function drawFromPools(pools: readonly SamplePool[], limit: number, selected: Map<string, CalibrateSampleItem>): void {
  const target = selected.size + limit;
  while (selected.size < target) {
    const previousSize = selected.size;
    for (const { bucket, units } of pools) {
      let unit = units.pop();
      while (unit && selected.has(unit.id)) unit = units.pop();
      if (unit) selected.set(unit.id, sampleItem(unit, bucket));
      if (selected.size === target) return;
    }
    if (selected.size === previousSize) return;
  }
}

function sampleItem(unit: UnitResult, bucket: string): CalibrateSampleItem {
  return {
    id: unit.id,
    bucket,
    name: unit.name,
    path: unit.path,
    line: unit.line,
    endLine: unit.endLine,
    lines: unit.lines,
    score: unit.score,
    rawComplexity: unit.rawComplexity,
    cyclomatic: unit.cyclomatic,
    sources: { ...unit.sources },
    statements: structuredClone(unit.statements),
    variables: structuredClone(unit.variables),
  };
}

function drawDisagreementPairs(
  baseUnits: readonly UnitResult[],
  baselineScores: ReadonlyMap<string, number>,
  eligible: readonly UnitResult[],
  pairLimit: number,
  selected: Map<string, CalibrateSampleItem>,
  random: () => number,
): void {
  // Prior rounds affect eligibility, not the ranking of the line-bounded cohort.
  const matched = baseUnits.filter((unit) => baselineScores.has(unit.id));
  const candidateRanks = averageRanks(matched.map((unit) => unit.score));
  const baselineRanks = averageRanks(matched.map((unit) => baselineScores.get(unit.id)!));
  const eligibleIds = new Set(eligible.map((unit) => unit.id));
  const movers = shuffle(matched.map((unit, i) => ({ unit, change: candidateRanks[i]! - baselineRanks[i]! }))
    .filter(({ unit, change }) => change !== 0 && eligibleIds.has(unit.id)), random)
    .sort((a, b) => b.change - a.change);

  const pairCount = Math.min(pairLimit, movers.filter(({ change }) => change > 0).length,
    movers.filter(({ change }) => change < 0).length);
  for (let i = 0; i < pairCount; i++) {
    const rise = movers[i]!.unit;
    const drop = movers[movers.length - i - 1]!.unit;
    selected.set(rise.id, sampleItem(rise, "disagreement-rise"));
    selected.set(drop.id, sampleItem(drop, "disagreement-drop"));
  }
}

function stressPools(
  buckets: readonly StressBucket[],
  eligible: readonly UnitResult[],
  upperTailUnits: readonly UnitResult[],
  random: () => number,
): SamplePool[] {
  const isDeclarative = ({ cyclomatic, lines, sources }: UnitResult) => lines >= 8 && cyclomatic <= 1 && sources.operations > 0 &&
    sources.conditions + sources.nesting + sources.paths + sources.variables === 0;
  const candidates: Record<StressBucket, () => UnitResult[]> = {
    "high-state": () => {
      const stateful = eligible.filter((unit) => unit.sources.variables > 0);
      const threshold = percentile(stateful.map((unit) => unit.sources.variables), 0.75);
      return stateful.filter((unit) => unit.sources.variables >= threshold);
    },
    declarative: () => eligible.filter(isDeclarative),
    "upper-tail": () => {
      const threshold = percentile(upperTailUnits.map((unit) => unit.rawComplexity), 0.95);
      return upperTailUnits.filter((unit) => unit.rawComplexity >= threshold);
    },
  };
  return buckets.map((bucket) => ({ bucket, units: shuffle(candidates[bucket](), random) }));
}

function stressBuckets(requested: readonly string[]): StressBucket[] {
  return [...new Set(requested)].map((bucket) => {
    const recognized = STRESS_BUCKETS.find((name) => name === bucket);
    if (!recognized) throw new Error(`Unknown calibration bucket ${JSON.stringify(bucket)}. Choose ${STRESS_BUCKETS.join(", ")}.`);
    return recognized;
  });
}

function selectSample(units: readonly UnitResult[], options: SampleOptions): CalibrateSampleFile {
  const { count = 24, seed = 0, minLines = 4, maxLines = DEFAULT_MAX_LINES, excludedIds, baselineScores } = options;
  if (!Number.isSafeInteger(count) || count < 0) throw new Error("Calibration sample count must be a non-negative integer.");
  if (!Number.isSafeInteger(seed)) throw new Error("Calibration seed must be a safe integer.");
  if (!Number.isSafeInteger(minLines) || !Number.isSafeInteger(maxLines) || minLines < 0 || minLines > maxLines) {
    throw new Error("Calibration line limits must be non-negative integers with minLines <= maxLines.");
  }

  const buckets = stressBuckets(options.buckets ?? []);
  const random = seededRandom(seed);
  const ordered = [...units].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const baseUnits = ordered.filter((unit) => unit.lines >= minLines && unit.lines <= maxLines);
  const eligible = baseUnits.filter((unit) => !excludedIds?.has(unit.id));
  const selected = new Map<string, CalibrateSampleItem>();
  if (baselineScores && count >= 2) {
    drawDisagreementPairs(baseUnits, baselineScores, eligible, Math.max(1, Math.floor(count / 4)), selected, random);
  }
  const remaining = count - selected.size;
  if (buckets.length && remaining > 0) {
    const upperTailUnits = options.maxLines === undefined && buckets.includes("upper-tail")
      ? ordered.filter((unit) => unit.lines >= minLines && unit.lines <= UPPER_TAIL_MAX_LINES && !excludedIds?.has(unit.id))
      : eligible;
    const stressLimit = Math.min(Math.max(1, remaining - 1), Math.max(buckets.length, Math.floor(remaining / 2)));
    drawFromPools(stressPools(buckets, eligible, upperTailUnits, random), stressLimit, selected);
  }
  if (selected.size < count) {
    const metric = baselineScores ? "score" : "rawComplexity";
    drawFromPools(stratifiedPools(eligible, count, random, metric), count - selected.size, selected);
  }
  return {
    schemaVersion: 1,
    root: resolve(options.root ?? process.cwd()),
    seed,
    calibrationFactor: options.config?.calibrationFactor ?? DEFAULT_CONFIG.calibrationFactor,
    items: shuffle([...selected.values()], random),
  };
}

export function selectCalibrationSample(
  units: readonly UnitResult[],
  { compareUnits, ...options }: CalibrateSampleOptions & { compareUnits?: readonly UnitResult[]; excludedIds?: ReadonlySet<string> },
): CalibrateSampleFile {
  const baselineScores = compareUnits && new Map(compareUnits.map(({ id, score }) => [id, score]));
  return selectSample(units, { ...options, baselineScores });
}

async function stageArtifact(staging: string, path: string, contents: string) {
  const stagedPath = resolve(staging, basename(path));
  const previous = await lstat(path).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  });
  if (previous && !previous.isFile()) throw new Error(`Calibration output is not a regular file: ${path}`);
  const backupPath = previous ? `${stagedPath}.previous` : undefined;
  if (backupPath) {
    await access(path, constants.W_OK);
    await copyFile(path, backupPath);
  }
  await writeFile(stagedPath, contents);
  if (previous) await chmod(stagedPath, previous.mode & 0o777);
  return { path, stagedPath, backupPath };
}

async function publishKit(outDir: string, artifacts: readonly { path: string; contents: string }[]): Promise<void> {
  await mkdir(outDir, { recursive: true });
  // Keep staging and backups on the same filesystem, with one writer per kit.
  const staging = resolve(outDir, ".crapload-calibration-write");
  await mkdir(staging, { mode: 0o700 });
  let preserveBackups = false;
  try {
    const staged = [];
    for (const { path, contents } of artifacts) staged.push(await stageArtifact(staging, path, contents));
    const published = [];
    try {
      for (const artifact of staged) {
        await rename(artifact.stagedPath, artifact.path);
        published.push(artifact);
      }
    } catch (error) {
      const restored = await Promise.allSettled(published.map(({ path, backupPath }) => (
        backupPath ? rename(backupPath, path) : rm(path)
      )));
      const failures = restored.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
      if (failures.length > 0) {
        preserveBackups = true;
        throw new AggregateError([error, ...failures], `Could not restore the calibration kit. Backups are in ${staging}.`);
      }
      throw error;
    }
  } finally {
    if (!preserveBackups) await rm(staging, { recursive: true, force: true });
  }
}

export async function writeCalibrationKit(
  sample: CalibrateSampleFile,
  outDir: string,
  root: string,
): Promise<{ samplePath: string; htmlPath: string }> {
  const sampleId = calibrationRoundId(sample);
  const answerKey = `${JSON.stringify(sample, null, 2)}\n`;
  const files = new Map<string, Promise<string[]>>();
  const items = await Promise.all(sample.items.map(async ({ id, name, path: unitPath, line, endLine, lines: lineCount }, index) => {
    const path = resolve(root, unitPath);
    const fromRoot = relative(root, path);
    if (isAbsolute(unitPath) || isAbsolute(fromRoot) || fromRoot === ".." || fromRoot.startsWith(`..${sep}`)) {
      throw new Error(`Calibration unit ${id} has a path outside the repository.`);
    }
    if (!files.has(path)) {
      // Keep the separators so the slice retains CRLF, CR, and TypeScript's Unicode line breaks.
      files.set(path, readFile(path, "utf8").then((source) => source.split(/(\r\n|[\r\n\u2028\u2029])/u)));
    }
    const lines = await files.get(path)!;
    if (!Number.isSafeInteger(line) || !Number.isSafeInteger(endLine) || line < 1 || endLine < line ||
      endLine > (lines.length + 1) / 2 || lineCount !== endLine - line + 1) {
      throw new Error(`Calibration unit ${id} has an invalid source range (${line}–${endLine}).`);
    }
    const source = lines.slice((line - 1) * 2, (endLine - 1) * 2 + 1).join("");
    // The analyzer qualifies class members with their class name.
    const highlight = name.includes(".") ? highlightClassMemberToHtml : highlightTypeScriptToHtml;
    return {
      id: `item-${sampleId}-${index + 1}`,
      codeHtml: highlight(source, extname(path).toLowerCase() === ".tsx"),
      lineCount,
      startLine: 1,
    };
  }));

  // The browser must start fresh when the displayed code changes.
  const content = JSON.stringify([sampleId, items.map(({ codeHtml }) => codeHtml)]);
  const roundId = createHash("sha256").update(content).digest("hex").slice(0, 24);
  const html = renderBlindRankingHtml(items, { roundId });
  const samplePath = resolve(outDir, "sample.json");
  const htmlPath = resolve(outDir, "blind-ranking.html");
  await publishKit(outDir, [{ path: samplePath, contents: answerKey }, { path: htmlPath, contents: html }]);
  return { samplePath, htmlPath };
}

async function readSampleItems(file: string): Promise<unknown[]> {
  const document: unknown = JSON.parse(await readFile(file, "utf8"));
  if (typeof document === "object" && document !== null && "schemaVersion" in document && document.schemaVersion === 1) {
    if ("items" in document && Array.isArray(document.items)) return document.items;
  }
  throw new Error(`Expected a schemaVersion 1 calibration sample in ${file}.`);
}

function rowId(row: unknown, file: string): string {
  if (typeof row === "object" && row !== null && "id" in row && typeof row.id === "string" && row.id.length > 0) {
    return row.id;
  }
  throw new Error(`Expected a non-empty unit ID in ${file}.`);
}

async function readExcludedIds(files: readonly string[]): Promise<ReadonlySet<string>> {
  const ids = await Promise.all(files.map(async (file) => (await readSampleItems(file)).map((row) => rowId(row, file))));
  return new Set(ids.flat());
}

export async function runCalibrateSample(
  options: CalibrateSampleOptions,
  analyzeUnits: (opts: { root: string; paths?: readonly string[]; config?: ResolvedConfig }) => Promise<AnalyzeReport>,
): Promise<{ sample: CalibrateSampleFile; samplePath: string; htmlPath: string }> {
  const root = resolve(options.root ?? process.cwd());
  const [report, baselineScores, excludedIds] = await Promise.all([
    analyzeUnits({ root, paths: options.paths, config: options.config }),
    options.compare ? readCalibrationComparison(options.compare) : undefined,
    readExcludedIds(options.excludeSamples ?? []),
  ]);
  const sample = {
    ...selectSample(report.results, { ...options, root, baselineScores, excludedIds }),
    calibrationFactor: report.calibrationFactor,
  };
  const output = await writeCalibrationKit(sample, options.outDir ?? resolve(root, "crapload-calibration"), root);
  return { sample, ...output };
}
