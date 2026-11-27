import ts from "typescript";
import type { UpwardCallee } from "../types.js";
import {
  classMemberFunction, isAssignmentOperator, isScoredFunction, jsxComponentName, referenceSymbol, unwrapExpression,
} from "./expressions.js";
import type { AnalysisUnit } from "./units.js";

type MemberAccess = ts.PropertyAccessExpression | ts.ElementAccessExpression;

function accessorUse(node: MemberAccess): "read" | "write" | "both" | "delete" {
  let target: ts.Node = node;
  while (target.parent) {
    const parent = target.parent;
    if (ts.isBinaryExpression(parent) && parent.left === target && isAssignmentOperator(parent.operatorToken.kind)) {
      return parent.operatorToken.kind === ts.SyntaxKind.EqualsToken ? "write" : "both";
    }
    if ((ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) &&
        (parent.operator === ts.SyntaxKind.PlusPlusToken || parent.operator === ts.SyntaxKind.MinusMinusToken)) {
      return "both";
    }
    if ((ts.isForOfStatement(parent) || ts.isForInStatement(parent)) && parent.initializer === target) return "write";
    if (ts.isDeleteExpression(parent)) return "delete";
    // An assignment target can be wrapped or nested in a destructuring pattern.
    if (ts.isParenthesizedExpression(parent) || ts.isNonNullExpression(parent) ||
        ts.isAsExpression(parent) || ts.isTypeAssertionExpression(parent) ||
        ts.isSatisfiesExpression(parent) || ts.isArrayLiteralExpression(parent) ||
        ts.isSpreadElement(parent)) {
      target = parent;
    } else if ((ts.isPropertyAssignment(parent) && parent.initializer === target) || ts.isSpreadAssignment(parent)) {
      target = parent.parent;
    } else {
      break;
    }
  }
  return "read";
}

export function upwardCallees(
  units: readonly AnalysisUnit[],
  source: ts.SourceFile,
  checker: ts.TypeChecker,
): Map<AnalysisUnit, UpwardCallee[]> {
  const invoked = new Set<ts.Symbol>();
  const functions = new Map<ts.Symbol, AnalysisUnit>();
  const members = new Map<ts.Declaration, AnalysisUnit>();

  function findInvoked(node: ts.Node): void {
    if (ts.isTypeNode(node)) return;
    if (ts.isCallExpression(node) || ts.isAwaitExpression(node) || ts.isYieldExpression(node)) {
      const target = node.expression && unwrapExpression(node.expression);
      const symbol = target && ts.isIdentifier(target) ? referenceSymbol(target, checker) : undefined;
      if (symbol) invoked.add(symbol);
    }
    ts.forEachChild(node, findInvoked);
  }
  findInvoked(source);

  for (const unit of units) {
    if (unit.kind === "class-member" && ts.isClassElement(unit.declaration)) {
      members.set(unit.declaration, unit);
    } else if (unit.symbol && ("fn" in unit.body || invoked.has(unit.symbol)) && !functions.has(unit.symbol)) {
      functions.set(unit.symbol, unit);
    }
  }

  const result = new Map<AnalysisUnit, UpwardCallee[]>();
  for (const caller of units) {
    const found = new Set<AnalysisUnit>();
    function record(callee: AnalysisUnit | undefined): void {
      if (callee && callee.start < caller.start) found.add(callee);
    }

    function visitMember(node: MemberAccess): void {
      const name = ts.isPropertyAccessExpression(node) ? node.name : unwrapExpression(node.argumentExpression);
      const staticallyNamed = ts.isPropertyAccessExpression(node) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name);
      const symbol = staticallyNamed ? checker.getSymbolAtLocation(name) : undefined;
      // An instantiated member can have a fresh symbol but retains its source declaration.
      for (const declaration of symbol?.declarations ?? []) {
        const callee = members.get(declaration);
        if (!callee) continue;
        if (ts.isGetAccessorDeclaration(declaration) || ts.isSetAccessorDeclaration(declaration)) {
          const use = accessorUse(node);
          const direction = ts.isGetAccessorDeclaration(declaration) ? "read" : "write";
          if (use !== "both" && use !== direction) continue;
        }
        record(callee);
      }
      visit(node.expression);
      if (ts.isElementAccessExpression(node)) visit(node.argumentExpression);
    }

    function visit(node: ts.Node): void {
      if (ts.isTypeNode(node)) return;
      if (ts.isClassElement(node)) {
        const fn = classMemberFunction(node);
        if (fn) {
          if (node.name && ts.isComputedPropertyName(node.name)) visit(node.name.expression);
          visit(fn.body);
        }
        return;
      }
      if (isScoredFunction(node)) {
        visit(node.body);
        return;
      }
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        const component = jsxComponentName(node);
        if (component) visit(component);
        visit(node.attributes);
        return;
      }
      if (ts.isJsxClosingElement(node)) return;
      if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
        visitMember(node);
        return;
      }
      if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) {
        const symbol = referenceSymbol(node, checker);
        if (symbol) record(functions.get(symbol));
      }
      ts.forEachChild(node, visit);
    }
    // Function declaration names, computed class member names and parameter
    // defaults are outside the bodies being scored.
    for (const fn of caller.functions) visit(fn.body);
    result.set(caller, [...found]
      .sort((left, right) => left.start - right.start)
      .map(({ name, nameLine }) => ({ name, line: nameLine })));
  }
  return result;
}
