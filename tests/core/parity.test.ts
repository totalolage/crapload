import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import type ts from "typescript";
import { expect, it } from "vitest";
import { resolveConfig } from "../../src/config.js";
import { analyzeFile } from "../../src/core/index.js";
import type { CauseItem, ScoreSources, StatementMeasure, UpwardCallee, VariablePenalty } from "../../src/types.js";

interface ReferenceUnit {
  name: string;
  line: number;
  upward: UpwardCallee[];
}

interface ReferenceMeasurement {
  complexity: number;
  statements: StatementMeasure[];
  variables: VariablePenalty[];
}

interface Reference {
  parseSource(file: string, text: string): { source: ts.SourceFile; checker: ts.TypeChecker };
  topLevelUnits(source: ts.SourceFile, checker: ts.TypeChecker): ReferenceUnit[];
  upwardCallees(units: ReferenceUnit[], source: ts.SourceFile, checker: ts.TypeChecker): void;
  measure(unit: ReferenceUnit, source: ts.SourceFile, checker: ts.TypeChecker): ReferenceMeasurement;
  unitCoverage(unit: ReferenceUnit, source: ts.SourceFile, covered: { position: number; covered: boolean }[]): number;
  calibratedComplexity(complexity: number, factor: number): number;
  explain(
    unit: ReferenceUnit & ReferenceMeasurement & {
      coverage: number; ordering: number; calibratedComplexity: number;
    },
    factor: number,
  ): { sources: ScoreSources; causes: CauseItem[] };
}

const fixtures = {
  "control.ts": `function helper() {}
export function run(input, xs) {
  const value = read();
  if (!(input.ok && input.ready)) return;
  for (const item of xs) {
    switch (item.code) {
      case 1: continue;
      case 2: work(item); break;
      default: break;
    }
    work(item);
  }
  try { work(value); } catch (error) { work(error); }
  return { value, helper };
}`,
  "callbacks.ts": `const wrapped = cache(x => work(x));
const declarative = build({ plan: x => outer({ argument: middle(inner(x)) }) });
export const run = x => x ? wrapped(x) : direct([work(x)], x.a().b());
export const shape = xs => xs.map(x => x && (x.ready || !x.ok) ? work(x) : undefined);
export default config => () => ({ config, declarative });`,
  "presets.ts": `export const table = pgTable("t", { value: column().references(() => details.key) });
export const details = db.table("other", { value: column().references(() => table.key) });
const task = Effect.gen(function* () { yield* work(); });
const direct = Effect.fnUntraced(function* () { yield* task; }, value => value.pipe(map(), work()));
export const named = Effect.fn("named")(function* () {
  yield* direct;
  return Effect.fn(function* () { yield* task; }, value => work(value));
}, value => value.pipe(map(), work()));`,
  "classes.ts": `function helper(x) { return x; }
export class Thing {
  constructor() {}
  method(xs) { return xs.map(helper); }
  run = (() => { const x = helper(1); work(); return x; }) as unknown;
  static { ignored(); }
}`,
};

// The v3 reference predates the nested-ternary and branch-scope weights.
const config = resolveConfig({ presets: ["effect", "drizzle"], weights: { nestedTernary: 0, branchScope: 0 } });
const referenceScores: Record<keyof typeof fixtures, [name: string, raw: number, score: number][]> = {
  "control.ts": [["helper", 0, 1], ["run", 28.459431618637296, 5.3873101445200735]],
  "callbacks.ts": [
    ["wrapped", 1.5, 1.03625], ["declarative", 3, 1.145], ["run", 11.5, 2.76125],
    ["shape", 18.5, 2.26875], ["default", 0.5, 1],
  ],
  "presets.ts": [["task", 1.5, 1.03625], ["direct", 7, 2.435], ["named", 13, 3.9995148148148143]],
  "classes.ts": [["helper", 0.5, 1], ["Thing.constructor", 0, 1], ["Thing.method", 1, 2], ["Thing.run", 2.5, 2.1087499999999997]],
};

function fixtureStatements(sourceText: string) {
  return sourceText.split("\n").map((text, index) => ({
    line: index + 1, column: text.length - text.trimStart().length, hits: index % 2,
  }));
}

it("reproduces v3 fixture scores without needing the external reference script", () => {
  for (const file of Object.keys(fixtures) as (keyof typeof fixtures)[]) {
    const sourceText = fixtures[file];
    const { results } = analyzeFile(file, sourceText, config, { statements: fixtureStatements(sourceText) });
    expect(results.map(({ name, rawComplexity, score }) => [name, rawComplexity, score]), file)
      .toEqual(referenceScores[file]);
  }
});

const configuredReference = process.env.CRAPLOAD_V3_REFERENCE;
const referencePath = configuredReference ??
  "/home/dev/.t3/worktrees/deskohub/t3-df834fc5/scripts/experimental-crap.cjs";

function loadReference(): Reference {
  const script = readFileSync(referencePath, "utf8");
  const cli = script.lastIndexOf('\nif (process.argv[2] === "--self-test")');
  if (cli === -1) throw new Error("The v3 reference CLI entry point was not found");
  // Load the calculator itself with the same TypeScript version as the port.
  return runInNewContext(
    script.slice(0, cli) + "\n({ parseSource, topLevelUnits, upwardCallees, measure, unitCoverage, calibratedComplexity, explain })",
    { require: createRequire(import.meta.url) },
    { filename: referencePath },
  );
}

it.skipIf(!configuredReference && !existsSync(referencePath))(
  "matches every v3 score component and cause on representative TypeScript fixtures",
  () => {
    const reference = loadReference();
    for (const [file, sourceText] of Object.entries(fixtures)) {
      const { source, checker } = reference.parseSource("/virtual/" + file, sourceText);
      const units = reference.topLevelUnits(source, checker);
      reference.upwardCallees(units, source, checker);
      const starts = source.getLineStarts();
      const statements = fixtureStatements(sourceText);
      const covered = statements.map(({ line, column, hits }) => ({
        position: starts[line - 1] + column, covered: hits > 0,
      }));
      const expected = units.map((unit) => {
        const measured = reference.measure(unit, source, checker);
        const coverage = reference.unitCoverage(unit, source, covered);
        const ordering = unit.upward.length;
        const calibratedComplexity = reference.calibratedComplexity(measured.complexity, config.calibrationFactor);
        return {
          name: unit.name, upward: unit.upward, coverage, ordering, calibratedComplexity,
          rawComplexity: measured.complexity, statements: measured.statements, variables: measured.variables,
          score: calibratedComplexity ** 2 * (1 - coverage / 100) ** 3 + calibratedComplexity + ordering,
          ...reference.explain({ ...unit, ...measured, coverage, ordering, calibratedComplexity }, config.calibrationFactor),
        };
      });
      const actual = analyzeFile(file, sourceText, config, { statements }).results
        .map(({ id, path, line, endLine, lines, functions, cyclomatic, ...scores }) => scores);
      expect(actual, file).toEqual(JSON.parse(JSON.stringify(expected)));
    }
  },
);
