import ts from "typescript";
import type { FunctionSpan, ResolvedConfig, UnitKind } from "../types.js";
import {
  classMemberFunction, isInlineFunction, isScoredFunction, matchesCallee, unwrapExpression,
} from "./expressions.js";
import type { ScoredFunction } from "./expressions.js";

type UnitBody =
  | { fn: ScoredFunction }
  | { initializer: ts.Expression; primary?: ScoredFunction };

export interface AnalysisUnit {
  id: string;
  name: string;
  kind: UnitKind;
  declaration: ts.Node;
  start: number;
  nameLine: number;
  symbol?: ts.Symbol;
  body: UnitBody;
  /** The functions that run after module initialization. */
  functions: ScoredFunction[];
}

function outermostFunctions(node: ts.Node): ScoredFunction[] {
  const functions: ScoredFunction[] = [];
  function visit(child: ts.Node): void {
    if (ts.isTypeNode(child)) return;
    if (isScoredFunction(child)) {
      functions.push(child);
      return;
    }
    ts.forEachChild(child, visit);
  }
  visit(node);
  return functions;
}

function primaryWrapperBody(
  initializer: ts.Expression,
  wrappers: readonly string[],
): ScoredFunction | undefined {
  if (!ts.isCallExpression(initializer) || !initializer.arguments.length) return;
  const callee = unwrapExpression(initializer.expression);
  const target = ts.isCallExpression(callee) ? callee.expression : callee;
  if (!matchesCallee(target, wrappers)) return;
  const first = unwrapExpression(initializer.arguments[0]);
  if (isInlineFunction(first)) return first;
}

export function topLevelUnits(
  path: string,
  source: ts.SourceFile,
  checker: ts.TypeChecker,
  config: ResolvedConfig,
): AnalysisUnit[] {
  const units: AnalysisUnit[] = [];
  const duplicates = new Map<string, number>();

  type UnitDeclaration = Omit<AnalysisUnit, "id" | "start" | "nameLine"> & {
    nameNode: ts.Node;
    startNode?: ts.Node;
  };

  function add({ nameNode, startNode, ...unit }: UnitDeclaration): void {
    const ordinal = 1 + (duplicates.get(unit.name) ?? 0);
    duplicates.set(unit.name, ordinal);
    const suffix = ordinal > 1 ? `#${ordinal}` : "";
    units.push({
      ...unit,
      id: `${path}::${unit.name}${suffix}`,
      start: (startNode ?? unit.declaration).getStart(source),
      nameLine: lineOf(source, nameNode.getStart(source)),
    });
  }

  function addValue(
    unit: Omit<UnitDeclaration, "body" | "functions">,
    value: ts.Expression,
  ): void {
    const initializer = unwrapExpression(value);
    if (isInlineFunction(initializer)) {
      add({ ...unit, body: { fn: initializer }, functions: [initializer] });
      return;
    }
    if (ts.isCallExpression(initializer) &&
        matchesCallee(initializer.expression, config.ignoredDeclarations)) return;
    const functions = outermostFunctions(initializer);
    if (!functions.length) return;
    const primary = functions.length === 1
      ? functions[0]
      : primaryWrapperBody(initializer, config.transparentWrappers);
    add({ ...unit, body: { initializer, primary }, functions });
  }

  for (const node of source.statements) {
    if (ts.isFunctionDeclaration(node) && isScoredFunction(node)) {
      add({
        kind: "function", name: node.name?.text ?? "default", nameNode: node.name ?? node,
        symbol: node.name && checker.getSymbolAtLocation(node.name),
        declaration: node, body: { fn: node }, functions: [node],
      });
    } else if (ts.isVariableStatement(node)) {
      for (const declaration of node.declarationList.declarations) {
        if (!ts.isIdentifier(declaration.name) || !declaration.initializer) continue;
        addValue({
          kind: "variable", name: declaration.name.text, nameNode: declaration.name,
          symbol: checker.getSymbolAtLocation(declaration.name),
          // The first declaration includes the statement's export and const/let/var tokens.
          startNode: declaration === node.declarationList.declarations[0] ? node : undefined,
          declaration,
        }, declaration.initializer);
      }
    } else if (ts.isExportAssignment(node) && !node.isExportEquals) {
      addValue({ kind: "default-export", name: "default", nameNode: node, declaration: node }, node.expression);
    } else if (ts.isClassDeclaration(node)) {
      for (const member of node.members) {
        const fn = classMemberFunction(member);
        if (!fn) continue;
        add({
          kind: "class-member",
          name: `${node.name?.text ?? "default"}.${member.name?.getText(source) ?? "constructor"}`,
          nameNode: member.name ?? member,
          symbol: member.name && checker.getSymbolAtLocation(member.name),
          declaration: member, body: { fn }, functions: [fn],
        });
      }
    }
  }
  return units;
}

export function lineOf(source: ts.SourceFile, position: number): number {
  return source.getLineAndCharacterOfPosition(position).line + 1;
}

export function functionBodySpans(unit: AnalysisUnit, source: ts.SourceFile): FunctionSpan[] {
  return unit.functions.map(({ body }) => {
    const start = body.getStart(source);
    const end = body.getEnd();
    return { start, end, startLine: lineOf(source, start), endLine: lineOf(source, end - 1) };
  });
}

const LOGICAL_OPERATORS = new Set([
  ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.AmpersandAmpersandEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken,
]);

function isDecision(node: ts.Node): boolean {
  return ts.isIfStatement(node) || ts.isIterationStatement(node, false) ||
    ts.isCatchClause(node) || ts.isCaseClause(node) || ts.isConditionalExpression(node) ||
    (ts.isOptionalChain(node) && "questionDotToken" in node && node.questionDotToken !== undefined) ||
    (ts.isBinaryExpression(node) && LOGICAL_OPERATORS.has(node.operatorToken.kind));
}

/** Sum decision points across pooled bodies and use one base path for the unit. */
export function unitCyclomatic(unit: AnalysisUnit): { functions: number; cyclomatic: number } {
  let functions = 0;
  let cyclomatic = 1;

  function visitFunction(fn: ScoredFunction): void {
    functions++;
    visit(fn.body);
  }

  function visit(node: ts.Node): void {
    if (ts.isTypeNode(node) || ts.isEnumDeclaration(node) || ts.isModuleDeclaration(node)) return;
    if (ts.isClassElement(node)) {
      const fn = classMemberFunction(node);
      if (fn) visitFunction(fn);
      return;
    }
    if (isScoredFunction(node)) {
      visitFunction(node);
      return;
    }
    if (isDecision(node)) cyclomatic++;
    ts.forEachChild(node, visit);
  }

  for (const fn of unit.functions) visitFunction(fn);
  return { functions, cyclomatic };
}
