import { chmod, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { DEFAULT_CONFIG } from "../config.js";
import type { AnalyzeReport, BaselineCheckResult, BaselineEntry, BaselineFile, UnitResult } from "../types.js";

export interface BaselineCheckOptions {
  tolerance?: number;
  strict?: boolean;
  maxScore?: number;
  /** The results cover a subset of the project, so absent entries may still exist. */
  checkedOnly?: boolean;
}

function sortEntries(entries: [string, BaselineEntry][]): Record<string, BaselineEntry> {
  return Object.fromEntries(entries.sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0));
}

/** Keep scores at full JavaScript number precision for zero-tolerance checks. */
export function createBaseline(report: AnalyzeReport, maxScore: number): BaselineFile {
  const entries = report.results
    .filter(({ score }) => score > maxScore)
    .map(({ id, score }): [string, BaselineEntry] => [id, { score }]);

  return {
    schemaVersion: 1,
    calibrationFactor: report.calibrationFactor,
    maxScore,
    entries: sortEntries(entries),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonnegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export async function readBaseline(filePath: string): Promise<BaselineFile> {
  const contents = await readFile(filePath, "utf8");
  const invalid = (reason: string, cause?: unknown) => new Error(`Invalid baseline ${filePath}: ${reason}`, { cause });

  let data: unknown;
  try {
    data = JSON.parse(contents);
  } catch (cause) {
    throw invalid("expected valid JSON", cause);
  }

  if (!isRecord(data)) throw invalid("expected an object");
  if (data.schemaVersion !== 1) throw invalid("schemaVersion must be 1");

  const { calibrationFactor, maxScore, entries } = data;
  if (!isNonnegativeNumber(calibrationFactor) || calibrationFactor === 0) {
    throw invalid("calibrationFactor must be a finite positive number");
  }
  if (!isNonnegativeNumber(maxScore)) throw invalid("maxScore must be a finite non-negative number");
  if (!isRecord(entries)) throw invalid("entries must be an object");

  const parsedEntries = Object.entries(entries).map(([id, entry]): [string, BaselineEntry] => {
    // A relative filename can begin with the same characters as the ID separator.
    const separator = id.indexOf("::", 1);
    if (separator === -1 || separator + 2 === id.length || isAbsolute(id.slice(0, separator))) {
      throw invalid(`invalid unit ID ${JSON.stringify(id)} (expected <relative-path>::<unit-name>)`);
    }
    if (!isRecord(entry) || !isNonnegativeNumber(entry.score)) {
      throw invalid(`entries[${JSON.stringify(id)}].score must be a finite non-negative number`);
    }
    return [id, { score: entry.score }];
  });

  return { schemaVersion: 1, calibrationFactor, maxScore, entries: sortEntries(parsedEntries) };
}

export async function writeBaseline(filePath: string, baseline: BaselineFile): Promise<void> {
  const { schemaVersion, calibrationFactor, maxScore, entries } = baseline;
  const ordered = { schemaVersion, calibrationFactor, maxScore, entries: sortEntries(Object.entries(entries)) };
  const contents = `${JSON.stringify(ordered, null, 2)}\n`;

  // Replace the file in one rename so concurrent readers always see complete JSON.
  const directory = await mkdtemp(join(dirname(filePath), ".crapload-baseline-"));
  try {
    const temporaryFile = join(directory, "baseline.json");
    await writeFile(temporaryFile, contents, "utf8");
    const destination = await stat(filePath).catch((error: unknown) => {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
      throw error;
    });
    if (destination) await chmod(temporaryFile, destination.mode & 0o777);
    await rename(temporaryFile, filePath);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export function compareBaseline(
  results: readonly UnitResult[],
  baseline: BaselineFile,
  {
    tolerance = DEFAULT_CONFIG.baseline.tolerance,
    strict = false,
    maxScore = baseline.maxScore,
    checkedOnly = false,
  }: BaselineCheckOptions = {},
): BaselineCheckResult {
  const check: BaselineCheckResult = { violations: [], tightenable: [], stale: [] };
  const seen = new Set<string>();

  for (const { id, score } of results) {
    seen.add(id);

    if (!Object.hasOwn(baseline.entries, id)) {
      if (score > maxScore) {
        check.violations.push({ id, reason: "new-unit-exceeds-max-score", score, limit: maxScore });
      }
      continue;
    }

    const { score: baselineScore } = baseline.entries[id];
    const upperLimit = baselineScore + tolerance;
    const lowerLimit = baselineScore - tolerance;

    if (score > upperLimit) {
      check.violations.push({ id, reason: "baseline-regression", score, limit: upperLimit });
    } else if (score < lowerLimit) {
      check.tightenable.push({ id, score, baselineScore });
      if (strict) {
        check.violations.push({ id, reason: "baseline-tightenable", score, limit: lowerLimit });
      }
    }
  }

  if (!checkedOnly) {
    for (const id of Object.keys(baseline.entries).sort()) {
      if (seen.has(id)) continue;
      check.stale.push(id);
      if (strict) {
        check.violations.push({ id, reason: "stale-baseline-entry", limit: baseline.entries[id].score });
      }
    }
  }

  return check;
}

export function applyBaselineToReport(
  report: AnalyzeReport,
  baseline: BaselineFile,
  options?: BaselineCheckOptions,
): AnalyzeReport {
  const check = compareBaseline(report.results, baseline, options);
  const violations = report.mode === "static" ? check.violations : [
    ...report.violations.filter(({ reason }) => reason === "exceeds-max-complexity"),
    ...check.violations,
  ];

  return {
    ...report,
    summary: { ...report.summary, passed: violations.length === 0, violations: violations.length },
    violations,
    baseline: check,
  };
}
