import type { CoverageData, StatementHit } from "../types.js";
import { normalizeCoveragePath } from "./path.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isInteger(value: unknown, minimum: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum;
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

  const data: CoverageData = new Map();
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
    const existing = data.get(path)?.statements;
    if (existing) existing.push(...statements);
    else data.set(path, { statements });
  }
  return data;
}
