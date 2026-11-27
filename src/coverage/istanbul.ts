import type { CoverageData, StatementHit } from "../types.js";
import { normalizeCoveragePath } from "./path.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isInteger(value: unknown, minimum: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum;
}

export function mergeIstanbulStatements(target: Map<string, StatementHit>, statements: readonly StatementHit[]): void {
  const occurrences = new Map<string, number>();
  for (const statement of statements) {
    const position = `${statement.line}:${statement.column}`;
    const occurrence = occurrences.get(position) ?? 0;
    occurrences.set(position, occurrence + 1);
    // Distinct statements in one file can start at the same coordinate.
    const key = `${position}:${occurrence}`;
    const previous = target.get(key);
    if (previous) previous.hits += statement.hits;
    else target.set(key, { ...statement });
  }
}

export function parseIstanbul(jsonText: string, root: string): CoverageData {
  let report: unknown;
  try {
    report = JSON.parse(jsonText.replace(/^\uFEFF/, ""));
  } catch (cause) {
    throw new Error("Invalid Istanbul coverage JSON", { cause });
  }
  if (!isRecord(report)) {
    throw new Error("Invalid Istanbul coverage JSON: expected an object keyed by file path");
  }

  const files = new Map<string, Map<string, StatementHit>>();
  for (const [rawPath, entry] of Object.entries(report)) {
    if (!isRecord(entry) || !isRecord(entry.statementMap) || !isRecord(entry.s)) {
      throw new Error(`Invalid Istanbul coverage for "${rawPath}": expected statementMap and s objects`);
    }

    const statements: StatementHit[] = [];
    for (const [id, location] of Object.entries(entry.statementMap)) {
      const start = isRecord(location) ? location.start : undefined;
      const hits = entry.s[id];
      if (!isRecord(start) || !isInteger(start.line, 1) || !isInteger(start.column, 0) || !isInteger(hits, 0)) {
        throw new Error(`Invalid Istanbul coverage for "${rawPath}": invalid statement "${id}"`);
      }
      statements.push({ line: start.line, column: start.column, hits });
    }

    const path = normalizeCoveragePath(rawPath, root);
    const hits = files.get(path) ?? new Map();
    mergeIstanbulStatements(hits, statements);
    files.set(path, hits);
  }
  const data: CoverageData = new Map();
  for (const [path, hits] of files) data.set(path, { statements: Array.from(hits.values()) });
  return data;
}
