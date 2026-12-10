import { expect, it } from "vitest";
import ts from "typescript";
import { resolveConfig } from "../../src/config.js";
import { analyzeFile, calibratedComplexity, estimateCalibrationFactor, parseSource } from "../../src/core/index.js";

const config = resolveConfig({ presets: ["effect", "drizzle"] });
const path = "src/fixture.ts";

function results(text: string) {
  return analyzeFile(path, text, config).results;
}

it("parses and binds all supported TypeScript extensions", () => {
  for (const extension of [".ts", ".mts", ".cts"]) {
    const { source, checker } = parseSource("source" + extension, "const f = (x: number) => x;");
    const declaration = source.statements.filter(ts.isVariableStatement)[0].declarationList.declarations[0];
    expect(checker.getSymbolAtLocation(declaration.name)?.name).toBe("f");
  }
  const plain = analyzeFile("component.tsx", "export const View = () => <main><b>plain</b></main>;", config);
  const dynamic = analyzeFile("component.tsx",
    "export const View = (items) => <main>{items.map(x => x ? <b>{get(x)}</b> : null)}</main>;", config);
  expect(plain.results[0].rawComplexity).toBe(0.5);
  expect(dynamic.results[0]).toMatchObject({ rawComplexity: 6.5, functions: 2, cyclomatic: 2 });
});

it.each([
  ["const f = async (id) => { return load(id); };", 1],
  ["const f = cache(async (id) => { return load(id); });", 1.5],
  ['const f = Effect.fn("f")(function* (id) { const x = yield* load(id); return x; });', 2.5],
  ['const f = Effect.fn("f")(function* (id) { const x = yield* load(id); return x; }, (e) => e.pipe(Effect.scoped));', 5.5],
  ["const s = build(a => a + 1, b => b + 2);", 6.5],
  ["export default function (x) { return x + 1; }", 1],
])("scores top-level bodies and wrappers in %s", (text, rawComplexity) => {
  expect(results(text)[0].rawComplexity).toBe(rawComplexity);
});

it("ignores Drizzle declarations and supports custom named and member matchers", () => {
  const text = `
    export const t = pgTable("t", { id: text("id").references(() => o.id) }, (t) => []);
    export const u = authSchema.table("u", { id: text("id").references(() => o.id) });
    export const v = x => x;
  `;
  expect(results(text).map(({ name }) => name)).toEqual(["v"]);
  expect(analyzeFile(path, text, resolveConfig({ presets: [] })).results.map(({ name }) => name))
    .toEqual(["t", "u", "v"]);
  const custom = resolveConfig({ ignoredDeclarations: ["make", "*.declare", "special.create"] });
  expect(analyzeFile(path, `
    const a = make(() => 1), b = api.nested.declare(() => 2);
    const c = special.create(() => 3), d = other.create(() => 4);
  `, custom).results.map(({ name }) => name)).toEqual(["d"]);
});

it("uses each class member declaration span and gives duplicate names stable suffixes", () => {
  expect(results(`class A {
    run(x) { return go(x); }
    stop = (() => { halt(); }) as any;
    item = api(() => ignored());
    static { init(); }
    get value() { return 1; }
    set value(x) { save(x); }
    constructor() {}
  }`).map(({ id, line, endLine, rawComplexity }) => [id, line, endLine, rawComplexity]))
    .toEqual([
      [path + "::A.run", 2, 2, 1],
      [path + "::A.stop", 3, 3, 0.5],
      [path + "::A.value", 6, 6, 0.5],
      [path + "::A.value#2", 7, 7, 0.5],
      [path + "::A.constructor", 8, 8, 0],
    ]);
});

it("pools functions and decisions, excluding parameters and class static blocks", () => {
  const [unit] = results(`export default cache((x = () => ignored()) => {
    if (x && value()) return () => x ? 1 : 2;
    class Local {
      static { if (ignored()) ignored(); }
      run() { for (const y of xs) use(y); }
    }
    return Local;
  });`);
  expect(unit).toMatchObject({ name: "default", functions: 3, cyclomatic: 5, line: 1, endLine: 8 });
  const [optional] = results("const f = input => input?.read()?.value ?? fallback();");
  expect(optional.cyclomatic).toBe(4);
});

it("reports unsupported local declarations and scores the surrounding body", () => {
  const report = analyzeFile(path, "function f() {\n enum Kind { A }\n namespace N {}\n return 1;\n}", config);
  expect(report.skipped.map(({ path, line }) => [path, line])).toEqual([[path, 2], [path, 3]]);
  expect(report.results[0].rawComplexity).toBe(0.5);
});

it.each([
  ["function a() { b(); } function b() {}", { a: [], b: [] }],
  ["function b() {} function a() { b(); b(); }", { b: [], a: ["b"] }],
  ["const c = () => 1; const b = () => c(); export const a = () => b() + c();", { c: [], b: ["c"], a: ["c", "b"] }],
  ["function b() {} function a(xs) { xs.forEach(b); }", { b: [], a: ["b"] }],
  ["function b() {} function a(xs) { return xs.map(x => () => b(x)); }", { b: [], a: ["b"] }],
  ["function b() {} function a() { return { b }; }", { b: [], a: ["b"] }],
  ["function a(n) { return n ? a(n - 1) : 0; }", { a: [] }],
  ["const limit = 3; const table = build(); function a() { return table[limit]; }", { a: [] }],
  ["function b() {} function a(b) { b(); }", { b: [], a: [] }],
  ["function b() {} function a(x: ReturnType<typeof b>) { return x.b; }", { b: [], a: [] }],
  ["const load = cache(() => 1); const a = () => load();", { load: [], a: ["load"] }],
  ["const load = Effect.gen(function* () {}); const a = Effect.fn(function* () { yield* load; });", { load: [], a: ["load"] }],
  ["const schema = make(x => x); const a = () => schema;", { schema: [], a: [] }],
  ["const check = x => x; const schema = refine(check, y => check(y));", { check: [], schema: ["check"] }],
  ["const check = x => x; const schema = refine(check, y => y);", { check: [], schema: [] }],
  ["function b() {} class A { run() { b(); } }", { b: [], "A.run": ["b"] }],
])("identifies distinct upward callees in %s", (text, expected) => {
  expect(Object.fromEntries(results(text).map(({ name, upward }) => [name, upward.map((item) => item.name)])))
    .toEqual(expected);
});

it("weights upward references to class members", () => {
  const report = analyzeFile(path, `
    class A {
      static first() {}
      local() {}
      later() { this.local(); }
      lookup() { this["local"](); }
    }
    function use() { return A.first; }
  `, resolveConfig({ weights: { ordering: 2.5 } }));
  expect(report.results.find(({ name }) => name === "A.later")).toMatchObject({
    ordering: 2.5, upward: [{ name: "A.local", line: 4 }],
  });
  expect(report.results.find(({ name }) => name === "A.lookup")).toMatchObject({
    ordering: 2.5, upward: [{ name: "A.local", line: 4 }],
  });
  expect(report.results.find(({ name }) => name === "use")).toMatchObject({
    ordering: 2.5, upward: [{ name: "A.first", line: 3 }],
  });
});

it("resolves generic member references through their source declarations", () => {
  const report = results(`
    class Box<T> { get(value: T) { return value; } }
    function use(box: Box<number>) { return box.get(4); }
  `);
  expect(report.find(({ name }) => name === "use")?.upward).toEqual([{ name: "Box.get", line: 2 }]);
});

it("resolves typed keys and assignment destructuring to earlier members", () => {
  const report = results(`class Box<T> {
    get value() { return 1; }
    method(value: T) { return value; }
  }
  function keyed(box: Box<number>, key: "method") { return box[key](4); }
  function assigned(box: Box<number>) { let value; ({ value } = box); return value; }
  function assignedTuple(tuple: [Box<number>]) { let value; ([{ value }] = tuple); return value; }
  function boundTuple(tuple: [Box<number>, Box<number>]) { for (const { value } of tuple) work(value); }
  function readEither(box: Box<number>, key: "method" | "value") { return box[key]; }
  `);
  expect(report.find(({ name }) => name === "keyed")?.upward).toEqual([{ name: "Box.method", line: 3 }]);
  expect(report.find(({ name }) => name === "assigned")?.upward).toEqual([{ name: "Box.value", line: 2 }]);
  expect(report.find(({ name }) => name === "assignedTuple")?.upward).toEqual([{ name: "Box.value", line: 2 }]);
  expect(report.find(({ name }) => name === "boundTuple")?.upward).toEqual([{ name: "Box.value", line: 2 }]);
  expect(report.find(({ name }) => name === "readEither")?.upward)
    .toEqual([{ name: "Box.value", line: 2 }, { name: "Box.method", line: 3 }]);
});

it("charges accessors by access direction and exempts top-level computed names", () => {
  const report = results(`function key() { return "computed"; }
class Entry {
  get value() { return 1; }
  set value(next: number) {}
  read() { return this.value; }
  write() { this.value = 2; }
  update() { this.value += 2; }
  assign(source) { ({ item: this["value"] } = source); }
  [key()]() {}
}`);
  const upwardLines = Object.fromEntries(report.map((unit) => [unit.id.slice(path.length + 2), unit.upward.map(({ line }) => line)]));
  expect(upwardLines).toEqual({
    key: [], "Entry.value": [], "Entry.value#2": [],
    "Entry.read": [3], "Entry.write": [4], "Entry.update": [3, 4], "Entry.assign": [4], 'Entry.[key()]': [],
  });
});

it("tracks a field key computed while a caller defines a local class", () => {
  const report = results(`function key() { return "field"; }
function outer() { class Local { [key()] = 1 } return Local }`);
  expect(report[1]).toMatchObject({ score: 2, upward: [{ name: "key", line: 1 }] });
});

it.each([["Widget", "Widget"], ["UI", "UI.Widget"]])(
  "tracks %s in JSX tags without charging markup operations",
  (binding, component) => {
    const { results: units } = analyzeFile("view.tsx", `
      function view() {
        const ${binding} = components();
        work();
        work();
        return <main><${component}/></main>;
      }
    `, config);
    expect(units[0].variables).toEqual([{
      name: binding, declarationLine: 3, lastUseLine: 6, distance: 2, penalty: Math.log2(3),
    }]);
    expect(units[0].statements.at(-1)?.operations).toBe(1);
    expect(units[0].rawComplexity).toBe(2 + Math.log2(3));
  },
);

it("estimates calibration from pooled complexity measurements", () => {
  const factor = estimateCalibrationFactor([
    { cyclomatic: 1, rawComplexity: 1 }, { cyclomatic: 4, rawComplexity: 7 },
  ]);
  expect(factor).toBe(0.5);
  expect(calibratedComplexity(1, factor)).toBe(1);
  expect(calibratedComplexity(7, factor)).toBe(4);
  expect(estimateCalibrationFactor([])).toBe(1);
});

it("ranks a single ternary below an if with returns, and guard ifs below nested ternaries", () => {
  const calibrated = resolveConfig({ weights: { flatOperation: 1.5, ordering: 0.1, conditionNegation: 2 } });
  const raw = (text: string, settings = config) => analyzeFile(path, text, settings).results[0].rawComplexity;
  const ifOne = `function foo(condition: boolean) {
    if (condition) {
      return "one value";
    }
    return "another value";
  }`;
  const ternaryOne = `const foo = (condition: boolean) => condition ? "one value" : "another value";`;
  const ifTwo = `function foo(conditionA: boolean, conditionB: boolean) {
    if (conditionA && !conditionB) {
      return "A";
    }
    if (conditionB && !conditionA) {
      return "B";
    }
    if (conditionA && conditionB) {
      return "AB";
    }
    return "Neither";
  }`;
  const ternaryTwo = `const foo = (conditionA: boolean, conditionB: boolean) =>
    conditionA ?
      conditionB ? "AB"
      : "A"
    : conditionB ? "B"
    : "Neither";`;
  for (const settings of [config, calibrated]) {
    expect(raw(ternaryOne, settings)).toBeLessThan(raw(ifOne, settings) / 2);
    expect(raw(ifTwo, settings)).toBeLessThan(raw(ternaryTwo, settings));
  }
  expect(analyzeFile(path, ternaryTwo, config).results[0].statements[0].counts.ternary).toBe(2);
});
