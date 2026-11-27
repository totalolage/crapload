import type { AnalyzeReport, FormatOptions, ScoreSources } from "../types.js";
import { activeThreshold, applyTop, flaggedUnits, gateViolations, rankedCauses, rankedSources, unitCount, unitLimit } from "./report-units.js";

const SOURCE_NAMES = {
  untested: "untested",
  paths: "paths",
  nesting: "nesting",
  ordering: "order",
  conditions: "cond",
  variables: "vars",
  operations: "ops",
  baseline: "baseline",
} satisfies Record<keyof ScoreSources, string>;

function status(report: AnalyzeReport, options: FormatOptions): string {
  const { summary } = report;
  const threshold = activeThreshold(report);
  if (summary.passed) {
    const label = report.mode === "static" ? "complexity score" : "score";
    const checked = options.changed
      ? `${summary.analyzed.toLocaleString("en-US")} changed ${summary.analyzed === 1 ? "unit" : "units"} checked`
      : `${unitCount(summary.analyzed)} checked`;
    const max = summary.distribution.max;
    const comparison = max <= threshold.value ? ` <= ${threshold.value.toFixed(1)}` : "";
    return `STATUS: PASS (${checked}, max ${label} ${max.toFixed(1)}${comparison})`;
  }

  const violations = gateViolations(report);
  const expectedReason = report.mode === "static" ? "exceeds-max-complexity" : "exceeds-max-score";
  if (violations.length && violations.every((violation) => violation.reason === expectedReason)) {
    return `STATUS: FAIL (${unitCount(violations.length)} exceed${violations.length === 1 ? "s" : ""} ${threshold.name} ${threshold.value})`;
  }
  const count = summary.violations.toLocaleString("en-US");
  return `STATUS: FAIL (${count} gate ${summary.violations === 1 ? "violation" : "violations"})`;
}

export function formatAgent(report: AnalyzeReport, options: FormatOptions = {}): string {
  const lines: string[] = [];
  const threshold = activeThreshold(report);
  const violations = gateViolations(report);
  const units = applyTop(flaggedUnits(report, options.minScore), report, options);
  for (const [index, unit] of units.entries()) {
    const label = report.mode === "static" ? "complexity score" : "score";
    const limit = unitLimit(violations, unit.id, threshold.value);
    const metrics = [`${label}: ${unit.score.toFixed(1)} (limit: ${limit.toFixed(1)})`, `lines: ${unit.lines}`];
    if (report.mode === "crap") {
      metrics.push(`coverage: ${unit.coverage === null ? "n/a" : `${Math.round(unit.coverage)}%`}`);
    }
    metrics.push(`nested_fns: ${Math.max(0, unit.functions - 1)}`);
    const breakdown = rankedSources(unit, report.mode)
      .filter(([, value]) => Math.abs(value) >= 0.05)
      .map(([source, value]) => `${SOURCE_NAMES[source]}=${value.toFixed(1)}`)
      .join(" ");
    if (lines.length) lines.push("");
    lines.push(
      `${index + 1}. ${unit.path}:${unit.line} ${unit.name}`,
      `   ${metrics.join(" | ")}`,
      `   breakdown: ${breakdown}`,
    );
    const causes = rankedCauses(unit, report.mode).slice(0, options.causes ?? 5);
    if (causes.length) lines.push("   fixes:");
    for (const cause of causes) {
      lines.push(`   - [${cause.points.toFixed(1)}] line ${cause.line}: ${cause.message} ${cause.fix}`);
    }
  }
  if (lines.length) lines.push("");
  if (lines.length || !report.summary.passed || !options.quiet) lines.push(status(report, options));
  return lines.join("\n");
}
