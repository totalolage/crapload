import { expect, it } from "vitest";
import { resolveConfig } from "../../src/config.js";
import { analyzeFile } from "../../src/core/index.js";

const path = "src/fixture.ts";
const config = resolveConfig();

it("pools Istanbul statements and LCOV lines inside function bodies", () => {
  const text = "const f = wrap(x => {\n  if (x) {\n    hit();\n  }\n  return items.map(y => miss(y));\n});";
  const statements = [
    { line: 1, column: 0, hits: 0 },
    { line: 2, column: 2, hits: 1 },
    { line: 3, column: 4, hits: 1 },
    { line: 5, column: 2, hits: 1 },
    { line: 5, column: 26, hits: 0 },
  ];
  expect(analyzeFile(path, text, config, { statements }).results[0].coverage).toBe(75);
  expect(analyzeFile(path, text, config, { statements: statements.slice(0, 1) }).results[0].coverage).toBe(100);
  expect(analyzeFile(path, text, config, { lines: [
    { line: 2, hits: 1 }, { line: 5, hits: 0 }, { line: 7, hits: 0 },
  ] }).results[0].coverage).toBe(50);
  expect(analyzeFile(path, text, config, { statements: [], lines: [{ line: 2, hits: 0 }] }).results[0].coverage)
    .toBe(0);
});

it("distinguishes same-line functions by Istanbul columns", () => {
  const text = "const f = () => yes(), g = () => no();";
  const statements = [
    { line: 1, column: text.indexOf("yes"), hits: 1 },
    { line: 1, column: text.indexOf("no"), hits: 0 },
  ];
  expect(analyzeFile(path, text, config, { statements }).results.map(({ coverage }) => coverage))
    .toEqual([100, 0]);
});

it("uses the configured calibration and explains both coverage and static scores", () => {
  const text = "function g() {}\nfunction f(a, b, xs) { const first = read(); if (a && !b) { for (const x of xs) work(x); } other(); return use(first, g); }";
  const custom = resolveConfig({ calibrationFactor: 0.25 });
  const coverage = { statements: [{ line: 2, column: text.split("\n")[1].indexOf("const"), hits: 1 },
    { line: 2, column: text.split("\n")[1].indexOf("return"), hits: 0 }] };
  const f = analyzeFile(path, text, custom, coverage).results[1];
  const staticF = analyzeFile(path, text, custom).results[1];
  expect(f.score).toBe(f.calibratedComplexity ** 2 * 0.5 ** 3 + f.calibratedComplexity + 1);
  expect(staticF.score).toBe(f.calibratedComplexity + 1);
  expect(staticF.coverage).toBeNull();
  expect(staticF.sources).not.toHaveProperty("untested");
  expect(Object.values(f.sources).reduce((sum, value) => sum + value, 0)).toBeCloseTo(f.score, 12);
  for (const statement of f.statements) {
    expect(Object.values(statement.parts).reduce((sum, value) => sum + value, 0)).toBeCloseTo(statement.cost, 12);
  }
  expect(f.sources.baseline).toBeCloseTo(0.75, 12);
  expect(new Set(f.causes.map(({ source }) => source)))
    .toEqual(new Set(["untested", "ordering", "conditions", "nesting", "paths", "operations", "variables"]));
  expect(f.causes.map(({ points }) => points)).toEqual(f.causes.map(({ points }) => points).sort((a, b) => b - a));
});

it("uses singular and plural condition wording without zero operations or multipliers", () => {
  const { results } = analyzeFile(path, `
    function one(a) { const ok = !a; }
    function many(a, b, c) { const ok = a && !b || c; }
  `, config);
  expect(results[0].causes[0].message).toBe("Condition uses 1 ! (+1).");
  expect(results[1].causes[0].message).toMatch(/^Condition combines /);
  expect(results[1].causes[0].message).not.toMatch(/0 operations|\(x\d+\)/);
});

it("rejects a score outside the numeric range before it can enter a report", () => {
  const extreme = resolveConfig({ calibrationFactor: Number.MAX_VALUE });
  const text = "function f() { work(); work(); work(); return work(); }";
  expect(() => analyzeFile(path, text, extreme)).toThrow("Score exceeds the numeric range for src/fixture.ts::f");
});

it("rejects nonfinite score components even when the headline fits", () => {
  const extreme = resolveConfig({ calibrationFactor: Number.MAX_VALUE, weights: { flatOperation: 1 } });
  expect(() => analyzeFile(path, "function f() { return f(); }", extreme))
    .toThrow("Score breakdown exceeds the numeric range for src/fixture.ts::f");
});

it("keeps offsetting finite source points additive near the numeric limit", () => {
  const large = resolveConfig({ calibrationFactor: 1e308, weights: { flatOperation: 1 } });
  const unit = analyzeFile(path, "function f(x) { x + 1; !x; }", large).results[0];
  expect(unit.sources).toMatchObject({ baseline: -1e308, operations: 1e308, conditions: 1e308 });
  expect(Object.values(unit.sources).reduce((sum, points) => sum + points, 0)).toBe(unit.score);
});

it("rejects a breakdown when cancellation removes the headline", () => {
  const large = resolveConfig({ calibrationFactor: 1e20, weights: { flatOperation: 1 } });
  expect(() => analyzeFile(path, "function f() { return 1; }", large))
    .toThrow("Score breakdown loses precision for src/fixture.ts::f");
});

it("keeps a partial-coverage score that fits even when complexity squared does not", () => {
  const text = "function f() {\n" + "step();\n".repeat(9) + "return step();\n}";
  const large = resolveConfig({ calibrationFactor: 1e155 / 4.5 });
  const lines = Array.from({ length: 10 }, (_, index) => ({ line: index + 2, hits: index === 0 ? 0 : 1 }));
  const unit = analyzeFile(path, text, large, { lines }).results[0];
  expect(unit.coverage).toBe(90);
  expect(unit.calibratedComplexity ** 2).toBe(Infinity);
  expect(unit.score / 1e307).toBeCloseTo(1, 12);
  expect(Object.values(unit.sources).every(Number.isFinite)).toBe(true);
  expect(unit.causes.every(({ points }) => Number.isFinite(points))).toBe(true);
});
