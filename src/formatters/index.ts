import type { AnalyzeReport, FormatOptions, OutputFormat } from "../types.js";
import { formatAgent } from "./agent.js";
import { formatJson } from "./json.js";
import { formatSarif } from "./sarif.js";
import { formatText } from "./text.js";

export { formatAgent, formatJson, formatSarif, formatText };

const formatters = {
  agent: formatAgent,
  json: formatJson,
  sarif: formatSarif,
  text: formatText,
};

export function formatReport(report: AnalyzeReport, format: OutputFormat, options?: FormatOptions): string {
  return formatters[format](report, options);
}
