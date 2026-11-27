import type { AnalyzeReport, UnitResult } from "../../src/types.js";

export const unit: UnitResult = {
  id: "src/checkout.ts::submitOrder",
  name: "submitOrder",
  path: "src/checkout.ts",
  line: 12,
  endLine: 37,
  lines: 26,
  functions: 3,
  coverage: 64.2,
  cyclomatic: 6,
  rawComplexity: 164,
  calibratedComplexity: 12.8,
  ordering: 2,
  score: 32.4,
  sources: {
    untested: 17.6,
    paths: 6.4,
    nesting: 2.8,
    operations: 1.2,
    conditions: 1.1,
    variables: 0.4,
    ordering: 2,
    baseline: 0.9,
  },
  causes: [
    { source: "conditions", points: 1.1, line: 17, code: "if (ready && valid)", message: "Condition uses 1 && (+3).", fix: "Name the condition." },
    { source: "untested", points: 17.6, line: 12, message: "Coverage is 64%.", fix: "Add tests for uncovered branches." },
    { source: "ordering", points: 2, line: 12, message: "Uses a function declared above it.", fix: "Move it below this function." },
    { source: "paths", points: 6.4, line: 29, code: "save(order)", message: "One operation; reached by 5 paths.", fix: "Return from earlier branches." },
  ],
  upward: [{ name: "deserializeOrder", line: 4 }],
  statements: [],
  variables: [],
};

export const smallUnit: UnitResult = {
  ...unit,
  id: "src/index.ts::start",
  name: "start",
  path: "src/index.ts",
  line: 1,
  endLine: 1,
  lines: 1,
  functions: 1,
  coverage: 100,
  score: 1,
  sources: { operations: 0.1, conditions: 0, nesting: 0, paths: 0, ordering: 0, variables: 0, baseline: 0.9 },
  causes: [],
  upward: [],
};

export const report: AnalyzeReport = {
  schemaVersion: 1,
  mode: "crap",
  root: "/project",
  coverageFiles: ["coverage/lcov.info", "packages/api/coverage/coverage-final.json"],
  calibrationFactor: 0.0725,
  summary: {
    analyzed: 2,
    skipped: 1,
    passed: false,
    violations: 1,
    thresholds: { maxScore: 30, maxComplexity: 15 },
    distribution: { max: 32.4, atLeast10: 1, atLeast30: 1, atLeast100: 0 },
  },
  violations: [{ id: unit.id, reason: "exceeds-max-score", score: 32.4, limit: 30 }],
  results: [smallUnit, unit],
  skipped: [{ path: "src/generated.ts", reason: "excluded" }],
};

export const passingReport: AnalyzeReport = {
  ...report,
  summary: {
    ...report.summary,
    analyzed: 1,
    passed: true,
    violations: 0,
    distribution: { max: 1, atLeast10: 0, atLeast30: 0, atLeast100: 0 },
  },
  violations: [],
  results: [smallUnit],
};
