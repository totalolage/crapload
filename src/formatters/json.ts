import type { AnalyzeReport, FormatOptions } from "../types.js";

export function formatJson(report: AnalyzeReport, _options?: FormatOptions): string {
  return JSON.stringify(report, null, 2);
}
