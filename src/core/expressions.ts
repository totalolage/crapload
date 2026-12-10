import ts from "typescript";
import type { ConditionCounts, ResolvedConfig } from "../types.js";
import { addPaths, multiplyPaths, type PathCount } from "./path-count.js";

export type ScoredFunction = ts.FunctionLikeDeclaration & { body: ts.ConciseBody };
type Logical = "and" | "or" | "nullish";

const LOGICAL_TOKENS = new Map<ts.SyntaxKind, Logical>([
  [ts.SyntaxKind.AmpersandAmpersandToken, "and"],
  [ts.SyntaxKind.AmpersandAmpersandEqualsToken, "and"],
  [ts.SyntaxKind.BarBarToken, "or"],
  [ts.SyntaxKind.BarBarEqualsToken, "or"],
  [ts.SyntaxKind.QuestionQuestionToken, "nullish"],
  [ts.SyntaxKind.QuestionQuestionEqualsToken, "nullish"],
]);
const EFFECT_PRIMARY_WRAPPERS = ["Effect.fn", "Effect.fnUntraced"];

export function unwrapExpression(expression: ts.Expression): ts.Expression {
  while (
    ts.isParenthesizedExpression(expression) || ts.isAsExpression(expression) ||
    ts.isSatisfiesExpression(expression) || ts.isNonNullExpression(expression) ||
    ts.isTypeAssertionExpression(expression)
  ) {
    expression = expression.expression;
  }
  return expression;
}

export function isScoredFunction(node: ts.Node): node is ScoredFunction {
  return ts.isFunctionLike(node) && "body" in node && node.body !== undefined;
}

export function isInlineFunction(node: ts.Node): node is ts.ArrowFunction | ts.FunctionExpression {
  return ts.isArrowFunction(node) || ts.isFunctionExpression(node);
}

export function classMemberFunction(member: ts.ClassElement): ScoredFunction | undefined {
  if (isScoredFunction(member)) return member;
  if (ts.isPropertyDeclaration(member) && member.initializer) {
    const value = unwrapExpression(member.initializer);
    if (isInlineFunction(value)) return value;
  }
}

function calleePath(expression: ts.Expression): string | undefined {
  const callee = unwrapExpression(expression);
  if (ts.isIdentifier(callee)) return callee.text;
  if (ts.isPropertyAccessExpression(callee)) {
    const receiver = calleePath(callee.expression);
    if (receiver) return `${receiver}.${callee.name.text}`;
  }
}

export function matchesCallee(expression: ts.Expression, patterns: readonly string[]): boolean {
  if (patterns.length === 0) return false;
  const callee = unwrapExpression(expression);
  if (ts.isPropertyAccessExpression(callee) && patterns.includes(`*.${callee.name.text}`)) {
    return true;
  }
  const path = calleePath(callee);
  return path !== undefined && patterns.includes(path);
}

export function isAssignmentExpression(expression: ts.Expression): boolean {
  const inner = unwrapExpression(expression);
  return ts.isBinaryExpression(inner) && isAssignmentOperator(inner.operatorToken.kind);
}

export function isAssignmentOperator(kind: ts.SyntaxKind): boolean {
  return kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment;
}

export function emptyConditionCounts(): ConditionCounts {
  return { and: 0, or: 0, nullish: 0, not: 0, neq: 0, ternary: 0 };
}

export function jsxComponentName(
  node: ts.JsxOpeningElement | ts.JsxSelfClosingElement,
): ts.Identifier | ts.JsxTagNamePropertyAccess | undefined {
  const { tagName } = node;
  if (ts.isPropertyAccessExpression(tagName)) return tagName;
  if (ts.isIdentifier(tagName) && !/^[a-z]|-/.test(tagName.text)) return tagName;
}

export function referenceSymbol(node: ts.Identifier | ts.PrivateIdentifier, checker: ts.TypeChecker): ts.Symbol | undefined {
  return ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node
    ? checker.getShorthandAssignmentValueSymbol(node.parent)
    : checker.getSymbolAtLocation(node);
}

export interface Callback {
  fn: ScoredFunction;
  branchDepth: number;
  transparent: boolean;
}

export function measureExpression(
  expression: ts.Expression,
  checker: ts.TypeChecker,
  config: ResolvedConfig,
  recordReference: (symbol: ts.Symbol) => void,
) {
  const counts = emptyConditionCounts();
  const callbacks: Callback[] = [];
  const { weights } = config;
  let operations = 0;
  let nested = 0;
  let penalty = 0;

  function countOperations(amount: number, branchDepth: number) {
    operations += amount;
    nested += amount * branchDepth;
  }

  function countCondition(kind: keyof ConditionCounts, amount: number, branchDepth: number) {
    counts[kind]++;
    penalty += amount;
    nested += amount * branchDepth;
  }

  function visit(
    node: ts.Node,
    callDepth: number,
    branchDepth: number,
    parentLogical?: Logical,
    transparent?: ScoredFunction,
  ): PathCount {
    if (isScoredFunction(node)) {
      callbacks.push({ fn: node, branchDepth, transparent: node === transparent });
      return 1;
    }
    if (ts.isTypeNode(node) || ts.isFunctionLike(node)) return 1;
    if (ts.isClassElement(node)) {
      const fn = classMemberFunction(node);
      if (fn) callbacks.push({ fn, branchDepth, transparent: false });
      return 1;
    }
    if (ts.isConditionalExpression(node)) {
      countOperations(1, branchDepth);
      // A ternary inside another ternary's branch makes the reader hold the outer condition with no block to mark it.
      if (branchDepth > 0) countCondition("ternary", weights.nestedTernary, branchDepth);
      const condition = visit(node.condition, callDepth, branchDepth);
      const whenTrue = visit(node.whenTrue, callDepth, branchDepth + 1);
      const whenFalse = visit(node.whenFalse, callDepth, branchDepth + 1);
      return multiplyPaths(condition, addPaths(whenTrue, whenFalse));
    }

    let nextLogical = ts.isParenthesizedExpression(node) ? parentLogical : undefined;
    if (ts.isBinaryExpression(node)) {
      const operator = node.operatorToken.kind;
      const logical = LOGICAL_TOKENS.get(operator);
      if (logical) {
        const switched = parentLogical !== undefined && parentLogical !== logical;
        countCondition(logical, switched ? weights.conditionSwitch : 1, branchDepth);
        nextLogical = logical;
      }
      if (parentLogical && (operator === ts.SyntaxKind.ExclamationEqualsToken ||
          operator === ts.SyntaxKind.ExclamationEqualsEqualsToken)) {
        const amount = parentLogical === "or" ? weights.conditionNegationInOr : weights.conditionNegation;
        countCondition("neq", amount, branchDepth);
      }
      if (!logical || isAssignmentOperator(operator)) countOperations(1, branchDepth);
    }
    if (ts.isPrefixUnaryExpression(node)) {
      if (node.operator === ts.SyntaxKind.ExclamationToken) {
        const operand = unwrapExpression(node.operand);
        const negatesLogical = ts.isBinaryExpression(operand) && LOGICAL_TOKENS.has(operand.operatorToken.kind);
        const amount = negatesLogical ? weights.conditionNegatedCompound
          : parentLogical === "or" ? weights.conditionNegationInOr : weights.conditionNegation;
        countCondition("not", amount, branchDepth);
        nextLogical = parentLogical;
      } else {
        countOperations(1, branchDepth);
      }
    }
    if (ts.isPostfixUnaryExpression(node) || ts.isAwaitExpression(node) || ts.isYieldExpression(node) ||
        ts.isTypeOfExpression(node) || ts.isVoidExpression(node) || ts.isDeleteExpression(node)) {
      countOperations(1, branchDepth);
    }
    if (ts.isIdentifier(node)) {
      const symbol = referenceSymbol(node, checker);
      if (symbol) recordReference(symbol);
    }

    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      countOperations(1 + callDepth, branchDepth);
      let outcomes = visit(node.expression, callDepth, branchDepth);
      const callee = unwrapExpression(node.expression);
      const flat = ts.isCallExpression(node) && ts.isPropertyAccessExpression(callee) &&
        (config.flatChainMethods.includes(callee.name.text) || matchesCallee(callee, config.flatChainMethods));
      const argumentDepth = flat ? callDepth : callDepth + 1;
      // Effect function wrappers use the unit's designated primary body. Their other callbacks
      // are ordinary nested bodies, including any callbacks in an Effect.fn call inside a unit.
      const wrapper = ts.isCallExpression(node) &&
        matchesCallee(callee, config.transparentWrappers) && !matchesCallee(callee, EFFECT_PRIMARY_WRAPPERS);
      for (const argument of node.arguments ?? []) {
        const inner = wrapper ? unwrapExpression(argument) : argument;
        const callback = wrapper && isInlineFunction(inner) ? inner : undefined;
        outcomes = multiplyPaths(outcomes, visit(argument, argumentDepth, branchDepth, undefined, callback));
      }
      return outcomes;
    }

    // JSX names and text carry no expression cost. Attributes and children can contain JavaScript.
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const component = jsxComponentName(node);
      if (component) visit(component, callDepth, branchDepth);
      return visit(node.attributes, callDepth, branchDepth);
    }
    if (ts.isJsxClosingElement(node)) return 1;
    if (ts.isJsxAttribute(node)) {
      return node.initializer ? visit(node.initializer, callDepth, branchDepth) : 1;
    }

    // Literals reset argument depth so config trees stay flat.
    const nextCallDepth = ts.isObjectLiteralExpression(node) || ts.isArrayLiteralExpression(node) ? 0 : callDepth;
    let outcomes: PathCount = 1;
    ts.forEachChild(node, child => {
      outcomes = multiplyPaths(outcomes, visit(child, nextCallDepth, branchDepth, nextLogical, transparent));
    });
    return outcomes;
  }

  const outcomes = visit(expression, 0, 0);
  return { counts, operations, nested, penalty, outcomes, callbacks };
}
