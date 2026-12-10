import ts from "typescript";
import { describe, expect, it } from "vitest";
import { resolveConfig } from "../../src/config.js";
import { isInlineFunction, isScoredFunction, unwrapExpression } from "../../src/core/expressions.js";
import { measureUnit } from "../../src/core/statements.js";

function measure(
  text: string,
  { config = resolveConfig({ presets: ["effect"] }), primary = false, fileName = "fixture.ts" } = {},
) {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const options = { noLib: true, noResolve: true };
  const host = ts.createCompilerHost(options);
  host.getSourceFile = name => name === fileName ? source : undefined;
  const checker = ts.createProgram([fileName], options, host).getTypeChecker();
  const declaration = source.statements[0]!;
  if (isScoredFunction(declaration)) return measureUnit({ fn: declaration }, source, checker, config);
  if (!ts.isVariableStatement(declaration)) throw new Error("Expected a fixture function or variable");
  const initializer = unwrapExpression(declaration.declarationList.declarations[0]!.initializer!);
  if (isInlineFunction(initializer)) return measureUnit({ fn: initializer }, source, checker, config);
  const argument = primary && ts.isCallExpression(initializer) && initializer.arguments[0];
  const candidate = argument ? unwrapExpression(argument) : undefined;
  const fn = candidate && isInlineFunction(candidate) ? candidate : undefined;
  return measureUnit({ initializer, primary: fn }, source, checker, config);
}

const referenceCases: [string, number][] = [
  ["const f = (a, b, c) => a && (b || !c);", 6.5],
  ["const f = (a, b, c, d, e) => a && b && c && d && e;", 4.5],
  ["const f = (a, b, c, d) => (a && b) || (c && d);", 7.5],
  ["const f = (a, b) => !(a && b);", 5.5],
  ["const f = (a, b) => a !== 1 || !b;", 6],
  ["const f = (a, b) => a === 1 || b;", 2],
  ["function f(a) { if (a) { work(); } done(); }", 3.5],
  ["function f(a) { if (a) return; done(); }", 2.5],
  ["function f(a) { if (a) work(); else other(); done(); }", 5],
  ["function f(a,b) { if(a) if(b) work(); }", 4.5],
  ["function f(a) { if(a) return; if(a) return; done(); }", 4.5],
  ["function f() { while (true) work(); }", 2],
  ["function f(xs) { for (const x of xs) work(x); }", 2],
  ["function f(xs) { for (const x of xs) work(x); done(); }", 2.5],
  ["function f(xs) { for (const x of load(xs)) { work(x); } }", 2.5],
  ["function f(n) { for (let i = 0; i < n; i++) work(i); }", 3],
  ["function f(xs) { for (const x of xs) { if (x) continue; work(x); } done(); }", 6.5],
  ["function f(xs) { for (const x of xs) { if (x) return x; } return null; }", 5],
  ["function f(xs) { for (const x of xs) { if (x) work(x); else other(x); log(x); } done(); }", 11],
  ["function f(a, xs) { if (a) work(); for (const x of xs) use(x); }", 7],
  ["function f(xs) { do { work(); } while (more() && !stop()); }", 5],
  ["function f() { if (!isValid(input)) return false; }", 3.5],
  ["function f() { const bad = !isValid(input); if (bad) return false; }", 3.5],
  ["function f(input) { if (!has({ value: find(input) })) return false; }", 4],
  ["function f(input) { const value = find(input); if (!has({ value })) return false; }", 4],
  ["const f = x => outer(middle(inner(x)));", 3.5],
  ["const f = x => outer([middle(x), other(x)]);", 2],
  ["function f() { const bad = !a(); const stale = !b(); if (bad || stale) return false; }", 7],
  ["function f() { if (c) { const bad = !a(); const stale = !b(); if (bad || stale) return false; } }", 14.5],
  ["function f() { const bad = !a(); if (other) return; }", 3.5],
  ["function f() { let bad = !a(); if (bad) return; }", 3.5],
  ["function f() { const bad = !a(); const other = !b(); if (bad) return; }", 6],
  ["function f() { const value = !a(); if (value.field) return; }", 3.5],
  ["function f() { const value = getValue(); if (value) return; }", 2.5],
  ["function f() { const bad = a() > 0; if (bad) return; }", 3],
  ["function f() { const a = read(); work(); if (a) return; }", 4],
  ["function f() { const a = read(); one(); two(); three(); if (a) return; }", 6],
  ["function f() { const x = foo(); { const x = bar(); if (x) return; } if (x) return; }", 7],
  ["function f() { const x = foo(); work(); return { x }; }", 2.5],
  ["function f(input) { const { [getKey()]: value = fallback() } = input; return value; }", 1.5],
  ["function f(input) { const earlier = build(); work(); const { value = earlier } = input; return value; }", 2.5],
  ["function f() { var x = read(); work(); var x = again(); work(); return x; }", 4.5],
  ["const f = (r, n) => r.enabled && (r.from === null || compare(n, r.from) >= 0) && (r.until === null || compare(n, r.until) < 0);", 11.5],
  ["function f(r, n) { if (!r.enabled) return false; const start = r.from === null || compare(n, r.from) >= 0; const end = r.until === null || compare(n, r.until) < 0; return start && end; }", 10.5],
  ["const f = x => x.a().b().c();", 2],
  ["const f = x => x.pipe(a(), b(), c());", 2.5],
  ["const f = x => a(b(x)).c(d(x));", 3.5],
  ["const f = a => b => work(a, b);", 1],
  ["const f = x => Effect.gen(function* () { if (x) return work(); return 0; });", 5],
  ["function f(xs) { xs.forEach(x => { work(x); }); }", 2],
  ["function f(xs) { const each = x => { work(x); }; xs.forEach(each); }", 2],
  ["function f(xs) { function each(x) { work(x); } xs.forEach(each); }", 2],
  ["function f(xs) { xs.forEach(x => { if (x) return; work(x); }); done(); }", 6.5],
  ["function f(xs) { return xs.map(n => n * 2); }", 4],
  ["function f(xs) { const result = []; for (const n of xs) result.push(n * 2); return result; }", 4 + Math.log2(3)],
  ["function f(xs) { return xs.filter(x => x.ok).map(x => x.id); }", 4.5],
  ["function* f() { const x = yield* load(); return x; }", 1.5],
  ["const f = a => a ? 1 : 0;", 1],
  ["function f(a) { const x = a ? 1 : 2; rest(); }", 2],
  ["function f(a) { log(a ? 1 : 2); rest(); }", 1.5],
  ["function f(a) { let x; x = a ? 1 : 2; rest(); }", 2.5],
  ["const f = (a, b) => a ? 1 : b ? 2 : 3;", 2.5],
  ["const f = (a, xs) => a ? xs.map(x => x + 1) : [];", 7.5],
  ["function f(p, a, b, c) { p ? (a && b) : c; }", 2.5],
  ["function f(p, a, b, c) { if (p) { a && b; } else { c; } }", 2.5],
  ["const f = a => a ?? 1;", 1.5],
  ["const f = (a, b, c) => (a ?? b) || c;", 4.5],
  ["const f = (a, b) => ({ x: a ?? 1, y: b ?? 2, z: !a });", 3.5],
  ["const f = (a, b) => check(!a, !b);", 3],
  ["function f(o) { o.x ??= 1; }", 1.5],
  ["function f(x) { switch (x) { case 1: return a(); case 2: return b(); default: return c(); } }", 10.5],
  ["function f(x) { switch (x) { case 1: a(); break; case 2: b(); break; } done(); }", 5 + Math.log2(3)],
  ["function f(x) { switch (x) { case 1: case 2: a(); break; default: b(); } done(); }", 6],
  ["function f(xs) { for (const x of xs) { switch (x) { case 1: continue; default: break; } work(); } }", 7.5],
  ["function f(x) { switch (x) { case 1: g(); break; default: } h(); }", 4],
  ["function f(x) { switch (x) { case 1: g(); break; case 2: } h(); }", 4.5],
  ["function f(x) { switch (x) { } h(); }", 1],
  ["function f() { try { work(); } catch (e) { report(e); } done(); }", 4],
  ["function f() { try { return work(); } finally { done(); } }", 1.5],
  ["const f = async (id) => { return load(id); };", 1],
  ["const s = build(a => a + 1, b => b + 2);", 6.5],
  ["export default function (x) { return x + 1; }", 1],
  ["function f() { class C { x = () => { g(); }; } }", 1.5],
  ["function f() { class C { x() { g(); } } }", 1.5],
  ["function f() { class C { x = (() => { g(); }) as any; y = call(); static { init(); } } }", 1.5],
  ["const f = () => (class { m() { g(); } p = call(); });", 2],
  ["const f = () => (class { m = () => { g(); }; static { init(); } });", 2],
];

describe("measureUnit", () => {
  it.each(referenceCases)("matches v3 for %s", (source, expected) => {
    const v3 = resolveConfig({ presets: ["effect"], weights: { nestedTernary: 0, branchScope: 0 } });
    expect(measure(source, { config: v3 }).complexity).toBe(expected);
  });

  it("charges each if branch scope by depth, and else-if once per branch", () => {
    expect(measure("function f(a) { if (a) return; done(); }").complexity).toBe(3.5);
    expect(measure("function f(a) { if (a) work(); else other(); done(); }").complexity).toBe(7);
    expect(measure("function f(a, b) { if (a) work(); else if (b) other(); }").statements.map(({ parts }) => parts.nesting))
      .toEqual([1, 1, 3, 2]);
  });

  it("penalizes ternaries nested in another ternary's branches", () => {
    const flat = measure("const f = (a) => a ? 1 : 2;");
    const nested = measure("const f = (a, b) => a ? (b ? 1 : 2) : 3;");
    const chained = measure("const f = (a, b) => a ? 1 : b ? 2 : 3;");
    expect(flat.statements[0].counts.ternary).toBe(0);
    expect(nested.statements[0]).toMatchObject({ penalty: 5, nested: 6, counts: { ternary: 1 } });
    expect(chained.complexity).toBe(nested.complexity);
  });

  it("scores only the designated primary callback at the wrapper's depth", () => {
    expect(measure("const f = cache(async (id) => { return load(id); });", { primary: true }).complexity).toBe(1.5);
    const source = 'const f = Effect.fn("f")(function* (id) { const x = yield* load(id); return x; }, (e) => e.pipe(Effect.scoped));';
    expect(measure(source, { primary: true }).complexity).toBe(5.5);
    expect(measure(source).complexity).toBe(8.5);
  });

  it("keeps Effect function finishers and nested Effect function callbacks at normal depth", () => {
    const direct = "const f = Effect.fnUntraced(() => work(), () => finish());";
    expect(measure(direct, { primary: true }).statements.map(statement => statement.depth)).toEqual([0, 0, 1]);
    const nested = "const f = () => Effect.fn(() => work(), () => finish());";
    expect(measure(nested).statements.map(statement => statement.depth)).toEqual([0, 1, 1]);
  });

  it("uses the configured names for flat arguments and transparent direct callbacks", () => {
    const source = "const f = () => Other.gen(() => work()).pipe(outer(inner()));";
    const config = resolveConfig({ flatChainMethods: ["pipe"], transparentWrappers: ["*.gen"] });
    expect(measure(source, { config }).complexity).toBe(4);
    expect(measure(source, { config: resolveConfig({ presets: ["effect"] }) }).complexity).toBe(6);
    expect(measure(source, { config: resolveConfig() }).complexity).toBe(7);
    expect(measure("const f = () => block((() => work()) as Fn, [() => work()]);", {
      config: resolveConfig({ transparentWrappers: ["block"] }),
    }).statements.map(statement => statement.depth)).toEqual([0, 0, 1]);
  });

  it("skips local enums and namespaces and continues scoring the unit", () => {
    const result = measure(`function f() {
      enum Kind { A = call() }
      namespace Local { export const a = work(); }
      done();
    }`);
    expect(result.complexity).toBe(0.5);
    expect(result.statements.map(statement => statement.line)).toEqual([4]);
    expect(result.skipped).toEqual([
      { reason: "unsupported EnumDeclaration", line: 2 },
      { reason: "unsupported ModuleDeclaration", line: 3 },
    ]);
  });

  it("scores JSX attributes, embedded ternaries, and callback bodies", () => {
    const result = measure(
      "function f(a) { const view = <div onClick={() => work()}>{a ? yes() : no()}</div>; done(); }",
      { fileName: "fixture.tsx" },
    );
    expect(result.statements.map(({ operations, depth, paths }) => [operations, depth, paths])).toEqual([
      [3, 0, 1], [2, 1, 1], [1, 0, 2],
    ]);
    expect(result.complexity).toBe(8);
  });

  it("uses the configured condition, operation, and variable weights", () => {
    const config = resolveConfig({
      weights: {
        flatOperation: 2, variableDistance: 3, conditionSwitch: 7,
        conditionNegatedCompound: 11, conditionNegationInOr: 5, conditionNegation: 4,
      },
    });
    const result = measure(`function f(a, b, c) {
      const first = get();
      work();
      return first !== a || !(b && !c);
    }`, { config });
    expect(result.variables).toEqual([{ name: "first", declarationLine: 2, lastUseLine: 4, distance: 1, penalty: 3 }]);
    expect(result.statements.at(-1)?.parts).toEqual({ operations: 4, conditions: 28, nesting: 0, paths: 0 });
    expect(result.complexity).toBe(39);
  });

  it("keeps statement costs additive when a measured path rejoins", () => {
    const result = measure("function f(a, b) { const value = read(); if (a && !b) work(); return use(value); }");
    for (const { parts, cost } of result.statements) {
      expect(Object.values(parts).reduce((sum, part) => sum + part, 0)).toBe(cost);
    }
    expect(result.complexity).toBe(
      result.statements.reduce((sum, statement) => sum + statement.cost, 0) +
      result.variables.reduce((sum, variable) => sum + variable.penalty, 0),
    );
  });
});
