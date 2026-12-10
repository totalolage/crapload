import ts from "typescript";
import type { ConditionCounts, ResolvedConfig, StatementMeasure, VariablePenalty } from "../types.js";
import {
  type Callback,
  type ScoredFunction,
  classMemberFunction,
  emptyConditionCounts,
  isAssignmentExpression,
  isInlineFunction,
  isScoredFunction,
  measureExpression,
  unwrapExpression,
} from "./expressions.js";
import { addPaths, log2Paths, multiplyPaths, reportedPaths, type PathCount } from "./path-count.js";

export type { ScoredFunction } from "./expressions.js";
export { classMemberFunction } from "./expressions.js";

type UnitInput = { fn: ScoredFunction } | { initializer: ts.Expression; primary?: ScoredFunction };
type Loop = ts.ForStatement | ts.ForOfStatement | ts.ForInStatement | ts.WhileStatement | ts.DoStatement;
type JumpTarget = { kind: "function" | "loop" } | { kind: "switch"; broken: PathCount };

export class UnsupportedStatementError extends Error {
  constructor(kind: string, readonly line: number) {
    super(`unsupported ${kind}`);
  }
}

interface Binding {
  name: string;
  line: number;
  statementIndex: number;
}

function bindingExpressions(name: ts.BindingName, expressions: ts.Expression[]) {
  if (ts.isIdentifier(name)) return;
  for (const element of name.elements) {
    if (!ts.isBindingElement(element)) continue;
    if (element.propertyName && ts.isComputedPropertyName(element.propertyName)) {
      expressions.push(element.propertyName.expression);
    }
    if (element.initializer) expressions.push(element.initializer);
    bindingExpressions(element.name, expressions);
  }
}

function declarationExpressions(declarations: ts.VariableDeclarationList): ts.Expression[] {
  const expressions: ts.Expression[] = [];
  for (const { initializer, name } of declarations.declarations) {
    if (initializer) expressions.push(initializer);
    bindingExpressions(name, expressions);
  }
  return expressions;
}

export function measureUnit(input: UnitInput, source: ts.SourceFile, checker: ts.TypeChecker, config: ResolvedConfig): {
  complexity: number;
  statements: StatementMeasure[];
  variables: VariablePenalty[];
  skipped: { reason: string; line: number }[];
} {
  const statements: StatementMeasure[] = [];
  const skipped: { reason: string; line: number }[] = [];
  const bindings = new Map<ts.Symbol, Binding>();
  const lastReferences = new Map<ts.Symbol, number>();
  const jumps: JumpTarget[] = [];
  let complexity = 0;

  function lineOf(node: ts.Node): number {
    return source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
  }

  function add(
    node: ts.Node,
    expressions: readonly ts.Expression[],
    depth: number,
    paths: PathCount,
    controlCost = 0,
    primary?: ScoredFunction,
    scopes = 0,
  ): PathCount {
    const counts = emptyConditionCounts();
    const callbacks: Callback[] = [];
    const statementIndex = statements.length;
    let operations = controlCost;
    let nested = 0;
    let outcomes: PathCount = 1;
    let penalty = 0;
    for (const expression of expressions) {
      const part = measureExpression(expression, checker, config, symbol => lastReferences.set(symbol, statementIndex));
      for (const key of Object.keys(counts) as (keyof ConditionCounts)[]) counts[key] += part.counts[key];
      operations += part.operations;
      penalty += part.penalty;
      nested += part.nested;
      outcomes = multiplyPaths(outcomes, part.outcomes);
      callbacks.push(...part.callbacks);
    }

    const base = operations + penalty;
    const positioned = base * (1 + depth) + nested;
    const parts = {
      operations: config.weights.flatOperation * operations,
      conditions: penalty,
      nesting: base * depth + nested + config.weights.branchScope * scopes * (1 + depth),
      paths: positioned * log2Paths(paths),
    };
    const cost = parts.operations + parts.conditions + parts.nesting + parts.paths;
    complexity += cost;
    statements.push({
      line: lineOf(node),
      kind: ts.SyntaxKind[node.kind],
      text: node.getText(source).replace(/\s+/g, " ").slice(0, 80),
      counts, penalty, operations, nested, depth, paths: reportedPaths(paths), cost, parts,
    });
    for (const callback of callbacks) {
      const callbackDepth = depth + callback.branchDepth;
      const nextDepth = callback.fn === primary || callback.transparent ? callbackDepth : callbackDepth + 1;
      functionBody(callback.fn, nextDepth, paths);
    }
    return outcomes;
  }

  function functionBody(fn: ScoredFunction, depth: number, paths: PathCount) {
    // Consecutive curried functions share the containing body's depth.
    while (!ts.isBlock(fn.body)) {
      const inner = unwrapExpression(fn.body);
      if (!isInlineFunction(inner)) break;
      fn = inner;
    }
    jumps.push({ kind: "function" });
    if (ts.isBlock(fn.body)) sequence(fn.body.statements, depth, paths);
    else add(fn.body, [fn.body], depth, paths, 1); // The implicit return costs one operation.
    jumps.pop();
  }

  function registerBinding(name: ts.BindingName) {
    if (ts.isIdentifier(name)) {
      const symbol = checker.getSymbolAtLocation(name);
      if (symbol && !bindings.has(symbol)) {
        // A declaration that contains a body ends after that body's statements.
        bindings.set(symbol, { name: name.text, line: lineOf(name), statementIndex: statements.length - 1 });
      }
      return;
    }
    for (const element of name.elements) {
      if (ts.isBindingElement(element)) registerBinding(element.name);
    }
  }

  function sequence(nodes: readonly ts.Statement[], depth: number, paths: PathCount): PathCount {
    for (const node of nodes) {
      if (paths === 0) break;
      paths = statement(node, depth, paths);
    }
    return paths;
  }

  function loop(node: Loop, depth: number, paths: PathCount): PathCount {
    const expressions: ts.Expression[] = [];
    if (ts.isForStatement(node) || ts.isForOfStatement(node) || ts.isForInStatement(node)) {
      const { initializer } = node;
      if (initializer) {
        if (ts.isVariableDeclarationList(initializer)) expressions.push(...declarationExpressions(initializer));
        else expressions.push(initializer);
      }
    }
    if (ts.isForStatement(node)) {
      if (node.condition) expressions.push(node.condition);
      if (node.incrementor) expressions.push(node.incrementor);
    } else {
      expressions.push(node.expression);
    }
    add(node, expressions, depth, paths, ts.isForOfStatement(node) && node.awaitModifier ? 2 : 1);
    jumps.push({ kind: "loop" });
    statement(node.statement, depth + 1, paths);
    jumps.pop();
    return paths;
  }

  function switchStatement(node: ts.SwitchStatement, depth: number, paths: PathCount): PathCount {
    const clauses = node.caseBlock.clauses;
    const labels = clauses.filter(ts.isCaseClause).map(clause => clause.expression);
    const entered = multiplyPaths(paths, add(node, [node.expression, ...labels], depth, paths, 1 + labels.length));
    const target: JumpTarget = { kind: "switch", broken: 0 };
    jumps.push(target);
    let fallthrough: PathCount = 0;
    for (const clause of clauses) {
      // Consecutive labels share the next non-empty body.
      if (clause.statements.length > 0) {
        fallthrough = sequence(clause.statements, depth + 1, addPaths(entered, fallthrough));
      }
    }
    jumps.pop();
    const canSkip = !clauses.some(ts.isDefaultClause) || clauses.at(-1)?.statements.length === 0;
    return addPaths(addPaths(fallthrough, target.broken), canSkip ? entered : 0);
  }

  function tryStatement(node: ts.TryStatement, depth: number, paths: PathCount): PathCount {
    const tried = sequence(node.tryBlock.statements, depth, paths);
    let caught: PathCount = 0;
    if (node.catchClause) {
      const { catchClause } = node;
      add(catchClause, [], depth, paths, 1);
      if (catchClause.variableDeclaration) registerBinding(catchClause.variableDeclaration.name);
      caught = sequence(catchClause.block.statements, depth + 1, paths);
    }
    const left = addPaths(tried, caught);
    if (!node.finallyBlock) return left;
    const after = sequence(node.finallyBlock.statements, depth, left || paths);
    return left ? after : 0;
  }

  function statement(node: ts.Statement, depth: number, paths: PathCount): PathCount {
    if (ts.isBlock(node)) return sequence(node.statements, depth, paths);
    if (ts.isIfStatement(node)) {
      // Each branch body opens a scope. An else-if continues the chain, and its own if counts its branches.
      const scopes = node.elseStatement && !ts.isIfStatement(node.elseStatement) ? 2 : 1;
      const entered = multiplyPaths(paths, add(node, [node.expression], depth, paths, 1, undefined, scopes));
      const yes = statement(node.thenStatement, depth + 1, entered);
      const no = node.elseStatement ? statement(node.elseStatement, depth + 1, entered) : entered;
      return addPaths(yes, no);
    }
    if (ts.isReturnStatement(node) || ts.isThrowStatement(node)) {
      add(node, node.expression ? [node.expression] : [], depth, paths, 1);
      return 0;
    }
    if (ts.isVariableStatement(node)) {
      const outcomes = add(node, declarationExpressions(node.declarationList), depth, paths);
      for (const { name } of node.declarationList.declarations) registerBinding(name);
      return multiplyPaths(paths, outcomes);
    }
    if (ts.isExpressionStatement(node)) {
      const outcomes = add(node, [node.expression], depth, paths);
      return isAssignmentExpression(node.expression) ? multiplyPaths(paths, outcomes) : paths;
    }
    if (ts.isFunctionDeclaration(node)) {
      if (!isScoredFunction(node)) return paths;
      add(node, [], depth, paths);
      functionBody(node, depth + 1, paths);
      if (node.name) registerBinding(node.name);
      return paths;
    }
    if (ts.isClassDeclaration(node)) {
      add(node, [], depth, paths);
      for (const member of node.members) {
        const fn = classMemberFunction(member);
        if (fn) functionBody(fn, depth + 1, paths);
      }
      if (node.name) registerBinding(node.name);
      return paths;
    }
    if (ts.isLabeledStatement(node)) return statement(node.statement, depth, paths);
    if (ts.isBreakStatement(node) || ts.isContinueStatement(node)) {
      const target = jumps.at(-1);
      if (ts.isBreakStatement(node) && !node.label && target?.kind === "switch") {
        target.broken = addPaths(target.broken, paths);
      } else {
        add(node, [], depth, paths, 1);
      }
      return 0;
    }
    if (ts.isForStatement(node) || ts.isForOfStatement(node) || ts.isForInStatement(node) ||
        ts.isWhileStatement(node) || ts.isDoStatement(node)) {
      return loop(node, depth, paths);
    }
    if (ts.isSwitchStatement(node)) return switchStatement(node, depth, paths);
    if (ts.isTryStatement(node)) return tryStatement(node, depth, paths);
    if (ts.isEmptyStatement(node) || ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) return paths;
    if (ts.isEnumDeclaration(node) || ts.isModuleDeclaration(node)) {
      skipped.push({ reason: `unsupported ${ts.SyntaxKind[node.kind]}`, line: lineOf(node) });
      return paths;
    }
    const kind = ts.isDebuggerStatement(node) ? "DebuggerStatement" : ts.SyntaxKind[node.kind];
    throw new UnsupportedStatementError(kind, lineOf(node));
  }

  if ("fn" in input) functionBody(input.fn, 0, 1);
  else add(input.initializer, [input.initializer], 0, 1, 0, input.primary);

  const variables = [...bindings].map(([symbol, binding]): VariablePenalty => {
    const furthest = Math.max(binding.statementIndex, lastReferences.get(symbol) ?? binding.statementIndex);
    const distance = Math.max(0, furthest - binding.statementIndex - 1);
    return {
      name: binding.name,
      declarationLine: binding.line,
      lastUseLine: statements[furthest]!.line,
      distance,
      penalty: config.weights.variableDistance * Math.log2(1 + distance),
    };
  });
  complexity += variables.reduce((sum, variable) => sum + variable.penalty, 0);
  return { complexity, statements, variables, skipped };
}
