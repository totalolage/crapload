import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { analyzeProject } from "../../src/core/index.js";

it("uses full declaration spans and coverage mode through the project entry point", async () => {
  const root = await mkdtemp(join(tmpdir(), "crapload-core-test-"));
  try {
    const changedPath = join(root, "fixture.ts");
    await writeFile(changedPath, [
      "export",
      "function changed() {",
      "  return work();",
      "}",
      "export function unchanged() {}",
    ].join("\n"));
    await writeFile(join(root, "untouched.ts"), "export function untouched() {}");
    const changed = new Map([[changedPath, [{ startLine: 1, endLine: 1 }]]]);
    const staticReport = await analyzeProject({ root, changed, thresholds: { maxComplexity: 1 } });
    expect(staticReport.mode).toBe("static");
    expect(staticReport.results.map(({ id }) => id)).toEqual(["fixture.ts::changed"]);
    expect(staticReport.results[0]).toMatchObject({ line: 1, endLine: 4, score: 1, coverage: null });
    expect(staticReport.summary.passed).toBe(true);

    const crapReport = await analyzeProject({
      root, changed, thresholds: { maxScore: 1.5 },
      coverage: { files: ["lcov.info"], data: new Map([["fixture.ts", { lines: [{ line: 3, hits: 0 }] }]]) },
    });
    expect(crapReport.mode).toBe("crap");
    expect(crapReport.results[0]).toMatchObject({ id: "fixture.ts::changed", score: 2, coverage: 0 });
    expect(crapReport.violations).toEqual([{
      id: "fixture.ts::changed", reason: "exceeds-max-score", score: 2, limit: 1.5,
    }]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("reports an unsupported sibling statement without losing the changed unit", async () => {
  const root = await mkdtemp(join(tmpdir(), "crapload-core-test-"));
  try {
    await writeFile(join(root, "fixture.ts"), [
      "function unchanged() { debugger; }",
      "export function changed() { return 1; }",
    ].join("\n"));
    const changed = new Map([["fixture.ts", [{ startLine: 2, endLine: 2 }]]]);
    const report = await analyzeProject({ root, changed });
    expect(report.results.map(({ id }) => id)).toEqual(["fixture.ts::changed"]);
    expect(report.skipped).toEqual([{ path: "fixture.ts", line: 1, reason: "unsupported DebuggerStatement" }]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("keeps the path contribution finite when merges or expression outcomes exceed the number range", async () => {
  const root = await mkdtemp(join(tmpdir(), "crapload-core-test-"));
  const branches = 1_030;
  try {
    const merges = "if (flag) {}\n".repeat(branches);
    const operands = Array.from({ length: branches }, () => "flag ? 1 : 0").join(", ");
    await writeFile(join(root, "fixture.ts"), `
      export function merges(flag) {
        ${merges}
        flag;
        return 1;
      }
      export function products(flag) {
        const values = [${operands}];
        values;
        return 1;
      }
    `);
    const report = await analyzeProject({ root, thresholds: { maxComplexity: 15 } });
    expect(report.summary.passed).toBe(false);
    expect(report.violations).toHaveLength(2);
    for (const unit of report.results) {
      expect(unit.score).toBeGreaterThan(15);
      expect(Number.isFinite(unit.score)).toBe(true);
      expect(unit.statements.at(-2)?.cost).toBe(0);
      expect(unit.statements.at(-1)?.parts.paths).toBe(branches);
      expect(unit.statements.at(-1)?.paths).toBe(Number.MAX_VALUE);
      expect(unit.causes.some(({ message }) => message.includes("reached by at least"))).toBe(true);
      expect(Object.values(unit.sources).reduce((sum, value) => sum + value, 0)).toBeCloseTo(unit.score, 8);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("fails the threshold for destructured and constrained reads of earlier members", async () => {
  const root = await mkdtemp(join(tmpdir(), "crapload-core-test-"));
  try {
    await writeFile(join(root, "fixture.ts"), `class Box {
      get value() { return 1; }
      method() { return 2; }
    }
    function caller(box: Box) {
      const { value, method: invoke } = box;
      return invoke() + value;
    }
    function constrained<K extends "value">(box: Box, key: K) { return box[key]; }`);
    const report = await analyzeProject({ root, thresholds: { maxComplexity: 1.5 } });
    expect(report.results.find(({ name }) => name === "caller")?.upward.map(({ name }) => name))
      .toEqual(["Box.value", "Box.method"]);
    expect(report.results.find(({ name }) => name === "constrained")?.upward.map(({ name }) => name))
      .toEqual(["Box.value"]);
    expect(report.summary.passed).toBe(false);
    expect(report.violations).toEqual([
      { id: "fixture.ts::caller", reason: "exceeds-max-complexity", score: 3.03625, limit: 1.5 },
      { id: "fixture.ts::constrained", reason: "exceeds-max-complexity", score: 2, limit: 1.5 },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("analyzes array rest and for-in destructuring assignments alongside class units", async () => {
  const root = await mkdtemp(join(tmpdir(), "crapload-core-test-"));
  try {
    await writeFile(join(root, "fixture.ts"), `class Box { read() { return 1; } }
    function arrayRest(xs) { let n; [...{length: n}] = xs; return n; }
    function forIn(xs) { let n; for ({length: n} in xs) {} return n; }`);
    const report = await analyzeProject({ root });
    expect(report.results.map(({ name }) => name)).toEqual(["Box.read", "arrayRest", "forIn"]);
    expect(report.skipped).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("fails the threshold for indexed, rest, and iterated member reads", async () => {
  const root = await mkdtemp(join(tmpdir(), "crapload-core-test-"));
  const names = ["indexed", "rest", "offsetRest", "iterated", "arrayRest", "arrayLoop"];
  try {
    await writeFile(join(root, "fixture.ts"), `class Box { get value() { return 1; } }
    function indexed(xs: { [key: string]: Box }) {
      let value; ({ first: {value} } = xs); return value;
    }
    function rest(xs: [Box]) {
      let value; [...[{value}]] = xs; return value;
    }
    function offsetRest(xs: [string, Box]) {
      let value; [, ...[{value}]] = xs; return value;
    }
    function iterated(xs: [Box]) {
      let value; for ({value} of xs) {} return value;
    }
    function arrayRest(xs: ReadonlyArray<Box>) {
      let value; [...[{value}]] = xs; return value;
    }
    function arrayLoop(xs: readonly Box[]) {
      let value; for ({value} of xs) {} return value;
    }`);
    const report = await analyzeProject({ root, thresholds: { maxComplexity: 1.5 } });
    expect(report.summary.passed).toBe(false);
    for (const name of names) {
      expect(report.results.find((unit) => unit.name === name)).toMatchObject({
        upward: [{ name: "Box.value", line: 1 }], score: 2.0725,
      });
    }
    expect(report.violations).toEqual(names.map((name) => ({
      id: `fixture.ts::${name}`, reason: "exceeds-max-complexity", score: 2.0725, limit: 1.5,
    })));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("keeps nested defaults, specific index signatures, and array element types in ordering", async () => {
  const root = await mkdtemp(join(tmpdir(), "crapload-core-test-"));
  const scores = {
    fallback: 2, genericFirst: 2.0725, specificFirst: 2.0725,
    nested: 2.0725, nestedIndex: 2.0725, matrices: 2.0725, eitherArray: 2.0725,
  };
  try {
    await writeFile(join(root, "fixture.ts"), `class Box { get value() { return 1; } }
    class Plain { value = 0; }
    function fallback(input: {inner?: undefined}) {
      const {inner: {value} = new Box()} = input; return value;
    }
    interface GenericFirst { [k: string]: unknown; [k: \`box-\${string}\`]: Box }
    interface SpecificFirst { [k: \`box-\${string}\`]: Box; [k: string]: unknown }
    function genericFirst(xs: GenericFirst) {
      let value; ({'box-1': {value}} = xs); return value;
    }
    function specificFirst(xs: SpecificFirst) {
      let value; ({'box-1': {value}} = xs); return value;
    }
    function nested(input: {items: Box[]}) {
      let value; ({items: [{value}]} = input); return value;
    }
    function nestedIndex(input: {[key: string]: Box[]}) {
      let value; ({items: [{value}]} = input); return value;
    }
    function matrices(xs: Box[][]) {
      let value; for ([{value}] of xs) {} return value;
    }
    function eitherArray(xs: readonly Box[] | readonly Plain[]) {
      let value; for ({value} of xs) {} return value;
    }`);
    const report = await analyzeProject({ root, thresholds: { maxComplexity: 1.5 } });
    for (const [name, score] of Object.entries(scores)) {
      expect(report.results.find((unit) => unit.name === name)).toMatchObject({
        upward: [{ name: "Box.value", line: 1 }], score,
      });
    }
    expect(report.summary.passed).toBe(false);
    expect(report.violations).toEqual(Object.entries(scores).map(([name, score]) => ({
      id: `fixture.ts::${name}`, reason: "exceeds-max-complexity", score, limit: 1.5,
    })));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("uses flow narrowing, instantiated types, and defaults inside untyped patterns", async () => {
  const root = await mkdtemp(join(tmpdir(), "crapload-core-test-"));
  try {
    await writeFile(join(root, "fixture.ts"), `class Box { get value() { return 1; } }
    class Plain { value = 0; }
    type Tagged = ['box', Box] | ['plain', Plain];
    function narrowed(xs: Tagged) {
      if (xs[0] === 'box') return 0;
      let value; ([, {value}] = xs); return value;
    }
    function fallback(input: any) {
      const {payload: {inner: {value} = new Box()}} = input; return value;
    }
    interface Batch<T> { items: T[] }
    function generic(xs: Batch<Box>) {
      let value; ({items: [{value}]} = xs); return value;
    }
    function genericNested(xs: Batch<readonly Box[]>) {
      let value; ({items: [[{value}]]} = xs); return value;
    }
    function fromUnion(xs: {items: Plain[]} | {items: Box[]}) {
      let value; ({items: [{value}]} = xs); return value;
    }`);
    const report = await analyzeProject({ root, thresholds: { maxComplexity: 1.5 } });
    expect(report.results.find(({ name }) => name === "narrowed")).toMatchObject({ score: 1.32625, upward: [] });
    const scores = { fallback: 2, generic: 2.0725, genericNested: 2.0725, fromUnion: 2.0725 };
    for (const [name, score] of Object.entries(scores)) {
      expect(report.results.find((unit) => unit.name === name)).toMatchObject({
        upward: [{ name: "Box.value", line: 1 }], score,
      });
    }
    expect(report.violations).toEqual(Object.entries(scores).map(([name, score]) => ({
      id: `fixture.ts::${name}`, reason: "exceeds-max-complexity", score, limit: 1.5,
    })));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("preserves generic array properties through aliases, unions, and member expressions", async () => {
  const root = await mkdtemp(join(tmpdir(), "crapload-core-test-"));
  const names = [
    "bound", "joined", "aliased", "aliasedArgument", "arrayAlias", "forwarded", "forwardedBound",
    "structuralAlias", "defaulted", "inherited", "inheritedGeneric", "identityAlias", "constrained",
    "nestedIdentity", "nestedArrayIdentity", "explicitIdentityArgument", "defaultIdentityArgument", "defaultOwner",
  ];
  try {
    await writeFile(join(root, "fixture.ts"), `class Box { get value() { return 1; } }
    class Plain { value = 0; }
    interface Holder<T = Box[]> { items: T }
    interface Batch<T> { items: T[] }
    type AliasHolder<T> = {items: T};
    interface Derived extends Holder<Box[]> {}
    interface DerivedGeneric<T> extends Holder<ReadonlyArray<T>> {}
    type Identity<T> = T;
    type IdentityHolder<T> = Identity<Holder<T>>;
    type DefaultIdentity<T = DefaultIdentity<Box[]>> = T;
    type DefaultOwner<T = DefaultOwner<Holder<Box[]>>> = T;
    type BoxBatch = Batch<readonly Box[]>;
    type Wrapped<T> = Holder<readonly T[]>;
    type Rows<T> = readonly T[];
    function bound(xs: Holder<Box[]>) {
      let value; ({items: [{value}]} = xs); return value;
    }
    function joined(xs: Batch<readonly Box[]> | {unrelated: true; items: readonly Plain[][]}) {
      let value; ({items: [[{value}]]} = xs); return value;
    }
    function aliased(xs: BoxBatch) {
      let value; ({items: [[{value}]]} = xs); return value;
    }
    function aliasedArgument(xs: Wrapped<Box>) {
      let value; ({items: [{value}]} = xs); return value;
    }
    function arrayAlias(xs: Holder<Rows<Box>>) {
      let value; ({items: [{value}]} = xs); return value;
    }
    function forwarded(xs: Batch<Box>) {
      let value; ([{value}] = xs.items); return value;
    }
    function forwardedBound(xs: Holder<Box[]>) {
      let value; ([{value}] = xs.items); return value;
    }
    function structuralAlias(xs: AliasHolder<Box[]>) {
      let value; ([{value}] = xs.items); return value;
    }
    function defaulted(xs: Holder) {
      let value; ([{value}] = xs.items); return value;
    }
    function inherited(xs: Derived) {
      let value; ([{value}] = xs.items); return value;
    }
    function inheritedGeneric(xs: DerivedGeneric<Box>) {
      let value; ([{value}] = xs.items); return value;
    }
    function identityAlias(xs: IdentityHolder<Box[]>) {
      let value; ([{value}] = xs.items); return value;
    }
    function constrained<T extends Holder<Box[]>>(xs: T) {
      let value; ([{value}] = xs.items); return value;
    }
    function nestedIdentity(xs: Identity<Identity<Holder<Box[]>>>) {
      let value; ([{value}] = xs.items); return value;
    }
    function nestedArrayIdentity(xs: Holder<Identity<Identity<Box[]>>>) {
      let value; ([{value}] = xs.items); return value;
    }
    function explicitIdentityArgument(xs: DefaultIdentity<Box[]>) {
      let value; ([{value}] = xs); return value;
    }
    function defaultIdentityArgument(xs: DefaultIdentity) {
      let value; ([{value}] = xs); return value;
    }
    function defaultOwner(xs: DefaultOwner) {
      let value; ([{value}] = xs.items); return value;
    }`);
    const report = await analyzeProject({ root, thresholds: { maxComplexity: 1.5 } });
    for (const name of names) {
      expect(report.results.find((unit) => unit.name === name)).toMatchObject({
        upward: [{ name: "Box.value", line: 1 }], score: 2.0725,
      });
    }
    expect(report.summary.passed).toBe(false);
    expect(report.violations).toEqual(names.map((name) => ({
      id: `fixture.ts::${name}`, reason: "exceeds-max-complexity", score: 2.0725, limit: 1.5,
    })));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("terminates expansion of a circular type alias in a source file being edited", async () => {
  const root = await mkdtemp(join(tmpdir(), "crapload-core-test-"));
  try {
    await writeFile(join(root, "fixture.ts"), `class Box { get value() { return 1; } }
    type Identity<T> = T;
    type Recursive<T> = Identity<Recursive<T[]>>;
    function cycle(xs: Recursive<Box>) {
      let value;
      ([{value}] = xs);
      ([{value}] = xs.items);
      return value;
    }`);
    const report = await analyzeProject({ root });
    expect(report.results.map(({ name }) => name)).toEqual(["Box.value", "cycle"]);
    expect(report.results[1].upward).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
