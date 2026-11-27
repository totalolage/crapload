import type { AnalyzeReport, CauseKind, FormatOptions, UnitResult } from "../types.js";
import { SOURCE_LABELS, flaggedUnits, rankedCauses, rankedSources } from "./report-units.js";

const RULE_IDS = {
  untested: "crapload/untested-complexity",
  paths: "crapload/merged-paths",
  nesting: "crapload/nesting",
  ordering: "crapload/file-order",
  conditions: "crapload/combined-conditions",
  variables: "crapload/long-lived-variables",
  operations: "crapload/operations",
} satisfies Record<CauseKind, string>;

type RuleId = (typeof RULE_IDS)[CauseKind];
const ruleSources = Object.keys(RULE_IDS) as CauseKind[];

function primaryRule(unit: UnitResult, mode: AnalyzeReport["mode"]): RuleId {
  const primary = rankedSources(unit, mode).find(([source]) => source !== "baseline")?.[0];
  return RULE_IDS[primary === undefined || primary === "baseline" ? "operations" : primary];
}

export function formatSarif(report: AnalyzeReport, options: FormatOptions = {}): string {
  const gateIds = new Set(report.summary.passed ? [] : report.violations.map((violation) => violation.id));
  const results = flaggedUnits(report, options.minScore).map((unit) => {
    const ruleId = primaryRule(unit, report.mode);
    const score = report.mode === "static" ? "complexity score" : "score";
    const message = [`${unit.name} has a ${score} of ${unit.score.toFixed(1)}.`];
    for (const cause of rankedCauses(unit, report.mode).slice(0, 3)) {
      message.push(`[${cause.points.toFixed(1)}] line ${cause.line}: ${cause.message} ${cause.fix}`);
    }
    return {
      ruleId,
      level: gateIds.has(unit.id) ? "error" : "warning",
      message: { text: message.join("\n") },
      locations: [{
        physicalLocation: {
          artifactLocation: { uri: unit.path.split("/").map(encodeURIComponent).join("/") },
          region: { startLine: unit.line },
        },
      }],
    };
  });

  return JSON.stringify({
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [{
      tool: {
        driver: {
          name: "crapload",
          rules: ruleSources.map((source) => ({
            id: RULE_IDS[source],
            shortDescription: { text: SOURCE_LABELS[source] },
          })),
        },
      },
      results,
    }],
  }, null, 2);
}
