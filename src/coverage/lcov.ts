import type { CoverageData } from "../types.js";
import { normalizeCoveragePath } from "./path.js";

export function parseLcov(lcovText: string, root: string): CoverageData {
  const entries = new Map<string, Map<number, number>>();
  let lines: Map<number, number> | undefined;

  for (const record of lcovText.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    if (record.startsWith("SF:")) {
      const rawPath = record.slice(3);
      if (!rawPath) throw new Error("Invalid LCOV coverage: empty SF record");
      const path = normalizeCoveragePath(rawPath, root);
      lines = entries.get(path) ?? new Map();
      entries.set(path, lines);
    } else if (record === "end_of_record") {
      lines = undefined;
    } else if (record.startsWith("DA:")) {
      const match = /^DA:(\d+),(\d+)(?:,[^,]*)?$/.exec(record);
      const line = Number(match?.[1]);
      const hits = Number(match?.[2]);
      if (!lines || !Number.isSafeInteger(line) || line < 1 || !Number.isSafeInteger(hits)) {
        throw new Error(`Invalid LCOV coverage: invalid line record "${record}"`);
      }
      lines.set(line, (lines.get(line) ?? 0) + hits);
    }
  }

  if (entries.size === 0 && lcovText.trim()) {
    throw new Error("Invalid LCOV coverage: expected an SF record");
  }

  const data: CoverageData = new Map();
  for (const [path, hitsByLine] of entries) {
    const lines = Array.from(hitsByLine, ([line, hits]) => ({ line, hits }));
    data.set(path, { lines });
  }
  return data;
}
