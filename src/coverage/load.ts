import { readFile, stat } from "node:fs/promises";
import { extname, resolve } from "node:path";
import type { CoverageData, CoverageFormat, FileCoverage, FunctionSpan, LineHit, LoadedCoverage, StatementHit } from "../types.js";
import { parseIstanbul } from "./istanbul.js";
import { parseLcov } from "./lcov.js";

export { normalizeCoveragePath } from "./path.js";

export function detectCoverageFormat(content: string, filePath?: string): CoverageFormat {
  if (/^\s*[\[{]/.test(content)) return "istanbul";
  if (/^\s*(?:TN:|SF:|end_of_record\b)/m.test(content)) return "lcov";

  const extension = extname(filePath ?? "").toLowerCase();
  if (extension === ".json") return "istanbul";
  if (extension === ".info" || extension === ".lcov") return "lcov";
  throw new Error(`Unrecognized coverage format${filePath ? ` in "${filePath}"` : ""}`);
}

interface FileHits {
  statements?: Map<string, StatementHit>;
  lines?: Map<number, LineHit>;
}

export async function loadCoverage(files: readonly string[], root: string): Promise<LoadedCoverage> {
  const paths = files.map(file => resolve(root, file));
  const merged = new Map<string, FileHits>();

  for (const file of paths) {
    let content: string;
    try {
      content = await readFile(file, "utf8");
    } catch (cause) {
      throw new Error(`Cannot read coverage file "${file}": ${(cause as Error).message}`, { cause });
    }

    let data: CoverageData;
    try {
      data = detectCoverageFormat(content, file) === "istanbul"
        ? parseIstanbul(content, root)
        : parseLcov(content, root);
    } catch (cause) {
      throw new Error(`Cannot parse coverage file "${file}": ${(cause as Error).message}`, { cause });
    }

    for (const [path, coverage] of data) {
      const hits = merged.get(path) ?? {};
      merged.set(path, hits);
      if (coverage.statements) {
        hits.statements ??= new Map();
        for (const statement of coverage.statements) {
          const key = `${statement.line}:${statement.column}`;
          const previous = hits.statements.get(key);
          if (previous) previous.hits += statement.hits;
          else hits.statements.set(key, statement);
        }
      }
      if (coverage.lines) {
        hits.lines ??= new Map();
        for (const line of coverage.lines) {
          const previous = hits.lines.get(line.line);
          if (previous) previous.hits += line.hits;
          else hits.lines.set(line.line, line);
        }
      }
    }
  }

  const data: CoverageData = new Map();
  for (const [path, hits] of merged) {
    const lines = hits.lines && Array.from(hits.lines.values());
    if (hits.statements) {
      data.set(path, { statements: Array.from(hits.statements.values()), ...(lines && { lines }) });
    } else if (lines) {
      data.set(path, { lines });
    }
  }
  return { files: paths, data };
}

export async function discoverDefaultCoverageFile(root: string): Promise<string | undefined> {
  for (const name of ["coverage-final.json", "lcov.info"]) {
    const path = resolve(root, "coverage", name);
    try {
      if ((await stat(path)).isFile()) return path;
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw cause;
    }
  }
  return undefined;
}

/** Provide the source's UTF-16 line starts to resolve Istanbul columns at body boundaries. */
export function computeUnitCoverage(
  fileCoverage: FileCoverage | undefined,
  spans: readonly FunctionSpan[],
  lineStarts?: readonly number[],
): number {
  const entries = fileCoverage?.statements?.length ? fileCoverage.statements : fileCoverage?.lines;
  let total = 0;
  let covered = 0;
  for (const entry of entries ?? []) {
    const lineStart = lineStarts?.[entry.line - 1];
    const nextLineStart = lineStarts?.[entry.line];
    const position = "column" in entry && typeof entry.column === "number" && lineStart !== undefined
      ? Math.min(lineStart + entry.column, nextLineStart === undefined ? Infinity : nextLineStart - 1)
      : undefined;
    const inside = spans.some(span => entry.line >= span.startLine && entry.line <= span.endLine
      && (position === undefined || (position >= span.start && position < span.end)));
    if (!inside) continue;
    total++;
    if (entry.hits > 0) covered++;
  }
  return total ? 100 * covered / total : 100;
}
