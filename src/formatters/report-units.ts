import type { AnalyzeReport, FormatOptions, ScoreSources, UnitResult, Violation } from "../types.js";

export const SOURCE_LABELS = {
  untested: "untested code",
  paths: "merged paths",
  nesting: "nesting",
  ordering: "file order",
  conditions: "combined conditions",
  variables: "long-lived variables",
  operations: "operations",
  baseline: "baseline",
} satisfies Record<keyof ScoreSources, string>;

export function rankedSources(unit: UnitResult, mode: AnalyzeReport["mode"]): [keyof ScoreSources, number][] {
  const parts: [keyof ScoreSources, number][] = [];
  for (const key of Object.keys(SOURCE_LABELS) as (keyof ScoreSources)[]) {
    if (mode === "static" && key === "untested") continue;
    const value = unit.sources[key];
    if (value !== undefined && value !== 0) parts.push([key, value]);
  }
  return parts.sort((a, b) => b[1] - a[1]);
}

export function rankedCauses(unit: UnitResult, mode: AnalyzeReport["mode"]) {
  return unit.causes
    .filter((cause) => mode === "crap" || cause.source !== "untested")
    .sort((a, b) => b.points - a.points);
}

export function gateViolations(report: AnalyzeReport) {
  if (report.summary.passed) return [];
  return report.violations;
}

export function flaggedUnits(report: AnalyzeReport, minScore: number | undefined) {
  const violations = new Set(gateViolations(report).map((violation) => violation.id));
  return report.results
    .filter((unit) => violations.has(unit.id) || (minScore !== undefined && unit.score >= minScore))
    .sort((a, b) => b.score - a.score);
}

export function activeThreshold(report: AnalyzeReport) {
  return report.mode === "static"
    ? { name: "maxComplexity", value: report.summary.thresholds.maxComplexity }
    : { name: "maxScore", value: report.summary.thresholds.maxScore };
}

export function applyTop<T>(units: T[], report: AnalyzeReport, options: FormatOptions): T[] {
  const top = options.top ?? (options.changed || !report.summary.passed ? undefined : 20);
  return units.slice(0, top);
}

export function unitCount(count: number): string {
  return `${count.toLocaleString("en-US")} ${count === 1 ? "unit" : "units"}`;
}

export function unitLimit(violations: readonly Violation[], id: string, fallback: number): number {
  return violations.find((violation) => violation.id === id)?.limit ?? fallback;
}
