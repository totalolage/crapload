import ts from "typescript";
import type { UpwardCallee } from "../types.js";
import { unwrapExpression } from "./expressions.js";
import type { AnalysisUnit } from "./units.js";

export function upwardCallees(
  units: readonly AnalysisUnit[],
  source: ts.SourceFile,
  checker: ts.TypeChecker,
): Map<AnalysisUnit, UpwardCallee[]> {
  const invoked = new Set<ts.Symbol>();
  const eligible = new Map<ts.Symbol, AnalysisUnit>();

  function symbolOf(node: ts.Node): ts.Symbol | undefined {
    if (ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node) {
      return checker.getShorthandAssignmentValueSymbol(node.parent);
    }
    if (ts.isElementAccessExpression(node)) {
      return checker.getSymbolAtLocation(node.argumentExpression);
    }
    return checker.getSymbolAtLocation(node);
  }

  function findInvoked(node: ts.Node): void {
    if (ts.isTypeNode(node)) return;
    if (ts.isCallExpression(node) || ts.isAwaitExpression(node) || ts.isYieldExpression(node)) {
      const target = node.expression && unwrapExpression(node.expression);
      const symbol = target && ts.isIdentifier(target) ? symbolOf(target) : undefined;
      if (symbol) invoked.add(symbol);
    }
    ts.forEachChild(node, findInvoked);
  }
  findInvoked(source);

  for (const unit of units) {
    if (unit.symbol && ("fn" in unit.body || invoked.has(unit.symbol)) && !eligible.has(unit.symbol)) {
      eligible.set(unit.symbol, unit);
    }
  }

  const result = new Map<AnalysisUnit, UpwardCallee[]>();
  for (const caller of units) {
    const found = new Set<AnalysisUnit>();
    function visit(node: ts.Node): void {
      if (ts.isTypeNode(node)) return;
      if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node) || ts.isElementAccessExpression(node)) {
        const symbol = symbolOf(node);
        const callee = symbol && eligible.get(symbol);
        if (callee && callee.start < caller.start) found.add(callee);
      }
      ts.forEachChild(node, visit);
    }
    for (const fn of caller.functions) visit(fn);
    result.set(caller, [...found]
      .sort((left, right) => left.start - right.start)
      .map(({ name, nameLine }) => ({ name, line: nameLine })));
  }
  return result;
}
