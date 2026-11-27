import type { AnalyzeReport, FormatOptions } from "../types.js";
import { SOURCE_LABELS, applyTop, flaggedUnits, rankedCauses, rankedSources, unitCount } from "./report-units.js";

export function formatText(report: AnalyzeReport, options: FormatOptions = {}): string {
  const notices = baselineNotices(report);
  if (options.quiet && report.summary.passed) return notices.join("\n");

  const { summary, mode } = report;
  const label = mode === "static" ? "complexity score" : `coverage: ${report.coverageFiles.join(", ")}`;
  const { atLeast10, atLeast30, atLeast100 } = summary.distribution;
  const count = (value: number) => value.toLocaleString("en-US");
  const lines = [
    `crapload: ${unitCount(summary.analyzed)} analyzed (${label})`,
    `          ${count(atLeast10)} >= 10 | ${count(atLeast30)} >= 30 | ${count(atLeast100)} >= 100`,
  ];

  const selected = summary.passed
    ? report.results.filter((unit) => unit.score >= (options.minScore ?? 0)).sort((a, b) => b.score - a.score)
    : flaggedUnits(report, options.minScore);
  for (const unit of applyTop(selected, report, options)) {
    const coverage = mode === "crap"
      ? `, coverage ${unit.coverage === null ? "n/a" : `${Math.round(unit.coverage)}%`}`
      : "";
    const nested = Math.max(0, unit.functions - 1);
    const functions = nested ? `, includes ${nested} nested function${nested === 1 ? "" : "s"}` : "";
    lines.push(
      "",
      `${points(unit.score)}  ${unit.name}  ${unit.path}:${unit.line}`,
      `        ${unit.lines} ${unit.lines === 1 ? "line" : "lines"}${coverage}${functions}`,
      "        Where the score comes from:",
    );
    for (const [source, value] of rankedSources(unit, mode)) {
      if (Math.abs(value) >= 0.05) lines.push(`          ${points(value)}  ${SOURCE_LABELS[source]}`);
    }
    const causes = rankedCauses(unit, mode).slice(0, options.causes ?? 5);
    if (causes.length) lines.push("        Biggest causes:");
    for (const cause of causes) {
      lines.push(
        `          ${points(cause.points)}  line ${cause.line}${cause.code ? `  ${cause.code}` : ""}`,
        `                  ${cause.message} ${cause.fix}`,
      );
    }
  }

  if (notices.length) lines.push("", ...notices);
  return lines.join("\n");
}

function baselineNotices({ baseline }: AnalyzeReport): string[] {
  const lines: string[] = [];
  if (baseline?.tightenable.length) {
    lines.push(`Baseline scores can be tightened for ${unitCount(baseline.tightenable.length)}.`);
  }
  if (baseline?.stale.length) {
    const stale = baseline.stale.length;
    lines.push(`The baseline contains ${stale.toLocaleString("en-US")} stale ${stale === 1 ? "entry" : "entries"}.`);
  }
  if (lines.length) {
    lines.push("Run crapload baseline to update it.");
  }
  return lines;
}

function points(value: number): string {
  return value.toFixed(1).padStart(6);
}
