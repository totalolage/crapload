import { describe, expect, it } from "vitest";
import { formatAgent, formatJson, formatReport, formatSarif, formatText } from "../../src/formatters/index.js";
import type { AnalyzeReport } from "../../src/types.js";
import { passingReport, report, smallUnit, unit } from "./fixtures.js";

describe("text formatter", () => {
  it("renders the coverage report and biggest causes in descending order", () => {
    expect(formatText(report, { causes: 2 })).toMatchInlineSnapshot(`
      "crapload: 2 units analyzed (coverage: coverage/lcov.info, packages/api/coverage/coverage-final.json)
                1 >= 10 | 1 >= 30 | 0 >= 100

        32.4  submitOrder  src/checkout.ts:12
              26 lines, coverage 64%, includes 2 nested functions
              Where the score comes from:
                  17.6  untested code
                   6.4  merged paths
                   2.8  nesting
                   2.0  file order
                   1.2  operations
                   1.1  combined conditions
                   0.9  baseline
                   0.4  long-lived variables
              Biggest causes:
                  17.6  line 12
                        Coverage is 64%. Add tests for uncovered branches.
                   6.4  line 29  save(order)
                        One operation; reached by 5 paths. Return from earlier branches."
    `);
  });

  it("labels static scores and omits coverage and untested contributions", () => {
    const staticReport: AnalyzeReport = { ...report, mode: "static", coverageFiles: [] };
    const text = formatText(staticReport);
    expect(text).toContain("(complexity score)");
    expect(text).not.toMatch(/\bCRAP\b|coverage|untested/i);
    expect(text).toContain("Condition uses 1 && (+3).");
  });

  it("prints tightening and stale-entry reminders in a passing report", () => {
    const withBaseline: AnalyzeReport = {
      ...passingReport,
      baseline: { violations: [], tightenable: [{ id: unit.id, score: 20, baselineScore: 32.4 }], stale: ["old"] },
    };
    expect(formatText(withBaseline, { top: 0 })).toContain(
      "Baseline scores can be tightened for 1 unit.\nThe baseline contains 1 stale entry.\nRun crapload baseline to update it.",
    );
    expect(formatText(withBaseline, { quiet: true })).toBe(
      "Baseline scores can be tightened for 1 unit.\nThe baseline contains 1 stale entry.\nRun crapload baseline to update it.",
    );
    expect(formatText(passingReport, { quiet: true })).toBe("");
    expect(formatText(report, { quiet: true })).toContain("submitOrder");
  });

  it("defaults to twenty on a project audit and shows all changed units unless explicitly capped", () => {
    const results = Array.from({ length: 25 }, (_, index) => ({
      ...smallUnit,
      id: String(index),
      name: `unit_${index}`,
      score: index + 1,
    }));
    const audit = { ...passingReport, results };
    const normal = formatText(audit);
    expect(normal.match(/unit_\d+/g)).toHaveLength(20);
    expect(normal.indexOf("unit_24")).toBeLessThan(normal.indexOf("unit_23"));
    expect(formatText(audit, { changed: true }).match(/unit_\d+/g)).toHaveLength(25);
    expect(formatText(audit, { changed: true, top: 2 }).match(/unit_\d+/g)).toHaveLength(2);
  });

  it("keeps a changed gate violation visible below the display minimum", () => {
    expect(formatText(report, { changed: true, minScore: 100 })).toContain("submitOrder");
    expect(formatText(report, { changed: true, minScore: 100, top: 0 })).not.toContain("submitOrder");
  });
});

describe("agent formatter", () => {
  it("prints the one-line passing verdict when nothing is flagged", () => {
    expect(formatAgent(passingReport, { changed: true })).toBe("STATUS: PASS (1 changed unit checked, max score 1.0 <= 30.0)");
    expect(formatAgent(passingReport, { quiet: true })).toBe("");
  });

  it("renders failed units with score sources and actionable causes", () => {
    expect(formatAgent(report, { causes: 2 })).toMatchInlineSnapshot(`
      "1. src/checkout.ts:12 submitOrder
         score: 32.4 (limit: 30.0) | lines: 26 | coverage: 64% | nested_fns: 2
         breakdown: untested=17.6 paths=6.4 nesting=2.8 order=2.0 ops=1.2 cond=1.1 baseline=0.9 vars=0.4
         fixes:
         - [17.6] line 12: Coverage is 64%. Add tests for uncovered branches.
         - [6.4] line 29: One operation; reached by 5 paths. Return from earlier branches.

      STATUS: FAIL (1 unit exceeds maxScore 30)"
    `);
  });

  it("reports explicitly flagged passing units and keeps violations below a display floor", () => {
    const details = formatAgent(passingReport, { minScore: 1, quiet: true });
    expect(details).toContain("1. src/index.ts:1 start");
    expect(details.split("\n").at(-1)).toBe("STATUS: PASS (1 unit checked, max score 1.0 <= 30.0)");
    expect(formatAgent(passingReport, { minScore: 2 })).not.toContain("src/index.ts");
    expect(formatAgent(report, { minScore: 100 })).toContain("submitOrder");
    expect(formatAgent(report, { top: 0 })).toBe("STATUS: FAIL (1 unit exceeds maxScore 30)");
  });

  it("uses the actual baseline limit for a regression", () => {
    const regression: AnalyzeReport = {
      ...report,
      violations: [{ id: unit.id, reason: "baseline-regression", limit: 31.5, score: 32.4 }],
    };
    const text = formatAgent(regression);
    expect(text).toContain("STATUS: FAIL (1 gate violation)");
    expect(text).toContain("score: 32.4 (limit: 31.5)");
  });
});

describe("JSON formatter", () => {
  it("preserves the complete stable report irrespective of display options", () => {
    const json = formatReport(report, "json", { quiet: true, top: 0, minScore: 100 });
    expect(JSON.parse(json)).toEqual(report);
    expect(json).toBe(formatJson(report));
    expect(json).toMatchSnapshot();
  });
});

describe("SARIF formatter", () => {
  it("emits a SARIF 2.1.0 run with declared rules, a physical location and three causes", () => {
    const sarif = JSON.parse(formatSarif(report, { top: 0, causes: 0 }));
    expect(sarif).toMatchObject({
      $schema: "https://json.schemastore.org/sarif-2.1.0.json",
      version: "2.1.0",
    });
    expect(sarif.runs).toHaveLength(1);
    const [run] = sarif.runs;
    expect(run.tool.driver.name).toBe("crapload");
    expect(run.tool.driver.rules.map((rule: { id: string }) => rule.id)).toEqual([
      "crapload/untested-complexity",
      "crapload/merged-paths",
      "crapload/nesting",
      "crapload/file-order",
      "crapload/combined-conditions",
      "crapload/long-lived-variables",
      "crapload/operations",
    ]);
    expect(run.results).toEqual([{
      ruleId: "crapload/untested-complexity",
      level: "error",
      locations: [{
        physicalLocation: {
          artifactLocation: { uri: "src/checkout.ts" },
          region: { startLine: 12 },
        },
      }],
      message: {
        text: [
          "submitOrder has a score of 32.4.",
          "[17.6] line 12: Coverage is 64%. Add tests for uncovered branches.",
          "[6.4] line 29: One operation; reached by 5 paths. Return from earlier branches.",
          "[2.0] line 12: Uses a function declared above it. Move it below this function.",
        ].join("\n"),
      },
    }]);
  });

  it("reports an explicit minimum as a warning and URI-encodes a static unit path", () => {
    const staticReport: AnalyzeReport = {
      ...passingReport,
      mode: "static",
      results: [{ ...unit, path: "src/my file#1.ts" }],
    };
    const sarif = JSON.parse(formatSarif(staticReport, { minScore: 10 }));
    expect(sarif.runs[0].results).toMatchObject([{
      ruleId: "crapload/merged-paths",
      level: "warning",
      message: { text: expect.stringContaining("complexity score") },
      locations: [{
        physicalLocation: {
          artifactLocation: { uri: "src/my%20file%231.ts" },
          region: { startLine: 12 },
        },
      }],
    }]);
    expect(sarif.runs[0].results[0].message.text).not.toContain("Coverage");
    expect(JSON.parse(formatSarif(passingReport)).runs[0].results).toEqual([]);
  });
});
