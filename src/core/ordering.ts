import ts from "typescript";
import type { UpwardCallee } from "../types.js";
import {
  classMemberFunction, isAssignmentOperator, isScoredFunction, jsxComponentName, referenceSymbol, unwrapExpression,
} from "./expressions.js";
import type { AnalysisUnit } from "./units.js";

type MemberAccess = ts.PropertyAccessExpression | ts.ElementAccessExpression;
type Access = "read" | "write" | "both" | "delete";
type DestructuringTarget = ts.BindingName | ts.Expression;
type DestructuringPattern = ts.BindingPattern | ts.ObjectLiteralExpression | ts.ArrayLiteralExpression;
type TypeBindings = ReadonlyMap<ts.Symbol, PatternReceiver>;

interface PatternReceiver {
  type: ts.Type;
  annotation?: ts.TypeNode;
  bindings?: TypeBindings;
  restStart?: number;
}

function asPattern(target: DestructuringTarget): DestructuringPattern | undefined {
  if (ts.isObjectBindingPattern(target) || ts.isArrayBindingPattern(target)) return target;
  const expression = unwrapExpression(target);
  if (ts.isObjectLiteralExpression(expression) || ts.isArrayLiteralExpression(expression)) return expression;
  if (ts.isBinaryExpression(expression) && expression.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
    return asPattern(expression.left);
  }
}

function numericKey(key: string): number | undefined {
  const value = Number(key);
  if (Number.isFinite(value) && String(value) === key) return value;
}

function sameBindings(left: TypeBindings | undefined, right: TypeBindings | undefined): boolean {
  if (left === right) return true;
  if (!left || !right || left.size !== right.size) return false;
  for (const [symbol, value] of left) {
    const other = right.get(symbol);
    if (other?.type !== value.type || other.annotation !== value.annotation || other.bindings !== value.bindings) return false;
  }
  return true;
}

function accessOf(node: MemberAccess): Access {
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

  function keysOf(expression: ts.Expression): string[] {
    const keys: string[] = [];
    function collect(type: ts.Type): void {
      if (type.flags & ts.TypeFlags.TypeParameter) {
        const constraint = checker.getBaseConstraintOfType(type);
        if (constraint && constraint !== type) collect(constraint);
      } else if (type.isUnion()) {
        for (const member of type.types) collect(member);
      } else if (type.isStringLiteral() || type.isNumberLiteral()) {
        keys.push(String(type.value));
      }
    }
    collect(checker.getTypeAtLocation(expression));
    return keys;
  }

  function applicableIndexes(receiver: ts.Type, key: string): readonly ts.IndexInfo[] {
    const indexes = checker.getIndexInfosOfType(receiver);
    if (!indexes.length) return indexes;
    const literal = checker.getStringLiteralType(key);
    const numeric = numericKey(key) !== undefined;
    const stringType = checker.getStringType();
    const numberType = checker.getNumberType();
    const specific = indexes.filter(({ keyType }) => keyType !== stringType &&
      (checker.isTypeAssignableTo(literal, keyType) || (numeric && keyType === numberType)));
    if (specific.length) return specific;
    const fallback = indexes.find(({ keyType }) => keyType === stringType);
    return fallback ? [fallback] : [];
  }

  function elementAnnotations(annotation: ts.TypeNode | undefined, flow: ts.Type, index?: number): ts.TypeNode[] {
    const seen = new Set<ts.TypeNode>();
    function canDescribeFlow(type: ts.TypeNode): boolean {
      const declared = checker.getTypeFromTypeNode(type);
      return checker.isTypeAssignableTo(declared, flow) || checker.isTypeAssignableTo(flow, declared);
    }
    function collect(type: ts.TypeNode | undefined): ts.TypeNode[] {
      if (!type || seen.has(type)) return [];
      seen.add(type);
      if (ts.isParenthesizedTypeNode(type) || ts.isOptionalTypeNode(type) ||
          (ts.isTypeOperatorNode(type) && type.operator === ts.SyntaxKind.ReadonlyKeyword)) {
        return collect(type.type);
      }
      if (ts.isUnionTypeNode(type)) return type.types.filter(canDescribeFlow).flatMap(collect);
      if (ts.isArrayTypeNode(type)) return [type.elementType];
      if (ts.isTupleTypeNode(type)) {
        if (checker.isTupleType(flow) && !canDescribeFlow(type)) return [];
        return type.elements.flatMap((part, position) => {
          if (ts.isRestTypeNode(part) || (ts.isNamedTupleMember(part) && part.dotDotDotToken)) {
            return index === undefined || index >= position ? collect(part.type) : [];
          }
          return index === undefined || index === position ? [ts.isNamedTupleMember(part) ? part.type : part] : [];
        });
      }
      if (ts.isTypeReferenceNode(type) && ts.isIdentifier(type.typeName)) {
        const declarations = checker.getSymbolAtLocation(type.typeName)?.declarations;
        if (!declarations?.length && (type.typeName.text === "Array" || type.typeName.text === "ReadonlyArray") &&
            type.typeArguments?.length === 1) return [type.typeArguments[0]];
        for (const declaration of declarations ?? []) {
          if (ts.isTypeAliasDeclaration(declaration) && !declaration.typeParameters?.length) return collect(declaration.type);
          if (ts.isTypeParameterDeclaration(declaration)) return collect(declaration.constraint);
        }
      }
      return [];
    }
    return collect(annotation);
  }

  function declaredType(symbol: ts.Symbol | undefined): ts.TypeNode | undefined {
    const declaration = symbol?.valueDeclaration;
    if (declaration && (ts.isParameter(declaration) || ts.isVariableDeclaration(declaration) ||
        ts.isPropertyDeclaration(declaration) || ts.isPropertySignature(declaration) ||
        ts.isGetAccessorDeclaration(declaration))) {
      return declaration.type;
    }
  }

  function sourceAnnotation(expression: ts.Expression): ts.TypeNode | undefined {
    if (ts.isParenthesizedExpression(expression)) return sourceAnnotation(expression.expression);
    if (ts.isAsExpression(expression) || ts.isTypeAssertionExpression(expression)) {
      return expression.type;
    }
    const node = unwrapExpression(expression);
    if (!ts.isIdentifier(node) && !ts.isPropertyAccessExpression(node)) return;
    return declaredType(checker.getSymbolAtLocation(ts.isIdentifier(node) ? node : node.name));
  }

  function receiverOf(expression: ts.Expression): PatternReceiver {
    return { type: checker.getTypeAtLocation(expression), annotation: sourceAnnotation(expression) };
  }

  function bindingsFor(type: ts.Type, receiver: PatternReceiver): TypeBindings | undefined {
    const inherited = receiver.bindings;
    if (!(type.flags & ts.TypeFlags.Object) || !((type as ts.ObjectType).objectFlags & ts.ObjectFlags.Reference)) {
      return inherited;
    }
    const reference = type as ts.TypeReference;
    const parameters = reference.target.typeParameters;
    if (!parameters?.length) return inherited;
    const argumentsOfType = checker.getTypeArguments(reference);
    const { annotation } = receiver;
    const declaredArguments = annotation && ts.isTypeReferenceNode(annotation) &&
      checker.getSymbolAtLocation(annotation.typeName) === reference.target.symbol ? annotation.typeArguments : undefined;
    const added = new Map(inherited);
    for (const [index, parameter] of parameters.entries()) {
      const type = argumentsOfType[index];
      if (!type) continue;
      const declared = declaredArguments?.[index];
      const resolved = declared && annotatedReceiver(declared, inherited);
      added.set(parameter.symbol, { ...resolved, type });
    }
    return added;
  }

  function annotatedReceiver(annotation: ts.TypeNode, bindings: TypeBindings | undefined): PatternReceiver {
    if (bindings && ts.isTypeReferenceNode(annotation) && !annotation.typeArguments?.length) {
      const symbol = checker.getSymbolAtLocation(annotation.typeName);
      const argument = symbol && bindings.get(symbol);
      if (argument) return argument;
    }
    return { type: checker.getTypeFromTypeNode(annotation), annotation, bindings };
  }

  function forEachElement(type: ts.Type, visit: (element: ts.Type) => void): void {
    const receiver = checker.getBaseConstraintOfType(type) ?? type;
    if (receiver.isUnion()) {
      for (const member of receiver.types) forEachElement(member, visit);
    } else if (checker.isTupleType(receiver)) {
      // With noLib, tuples retain type arguments but have no numeric index signature.
      const tuple = receiver as ts.TupleTypeReference;
      for (const [index, element] of checker.getTypeArguments(tuple).entries()) {
        if (tuple.target.elementFlags[index] & ts.ElementFlags.Variadic) forEachElement(element, visit);
        else visit(element);
      }
    } else {
      const element = checker.getIndexTypeOfType(receiver, ts.IndexKind.Number);
      if (element) visit(element);
    }
  }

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
    const scannedPatterns = new Map<DestructuringPattern, PatternReceiver[]>();
    function record(callee: AnalysisUnit | undefined): void {
      if (callee && callee.start < caller.start) found.add(callee);
    }

    function recordMember(symbol: ts.Symbol | undefined, access: Access): void {
      // An instantiated member can have a fresh symbol but retains its source declaration.
      for (const declaration of symbol?.declarations ?? []) {
        const callee = members.get(declaration);
        if (!callee) continue;
        if (ts.isGetAccessorDeclaration(declaration) || ts.isSetAccessorDeclaration(declaration)) {
          const direction = ts.isGetAccessorDeclaration(declaration) ? "read" : "write";
          if (access !== "both" && access !== direction) continue;
        }
        record(callee);
      }
    }

    function readKey(receiver: PatternReceiver, key: string, target?: DestructuringTarget): void {
      if (receiver.restStart !== undefined) {
        // A rest array owns its usual Array properties, but retains its source elements.
        const index = numericKey(key);
        if (index === undefined || !Number.isSafeInteger(index) || index < 0) return;
        key = String(receiver.restStart + index);
      }

      const type = checker.getNonNullableType(receiver.type);
      const pattern = target && asPattern(target);
      for (const constituent of type.isUnion() ? type.types : [type]) {
        const symbol = checker.getPropertyOfType(constituent, key);
        recordMember(symbol, "read");
        if (!pattern) continue;
        const bindings = bindingsFor(constituent, receiver);
        if (symbol) {
          readPattern(pattern, { type: checker.getTypeOfSymbol(symbol), annotation: declaredType(symbol), bindings });
        } else {
          for (const index of applicableIndexes(constituent, key)) {
            readPattern(pattern, { type: index.type, annotation: index.declaration?.type, bindings });
          }
        }
      }
      if (!pattern) return;
      const position = numericKey(key);
      if (position !== undefined && Number.isSafeInteger(position) && position >= 0) {
        for (const annotation of elementAnnotations(receiver.annotation, type, position)) {
          readPattern(pattern, annotatedReceiver(annotation, receiver.bindings));
        }
      }
    }

    function readNamedMember(
      receiver: PatternReceiver,
      name: ts.PropertyName | undefined,
      target?: DestructuringTarget,
    ): void {
      if (!name) return;
      const keys = ts.isComputedPropertyName(name) ? keysOf(name.expression) : [name.text];
      for (const key of keys) readKey(receiver, key, target);
    }

    function readPattern(pattern: DestructuringPattern, receiver: PatternReceiver): void {
      const scanned = scannedPatterns.get(pattern);
      if (scanned?.some(({ type, annotation, bindings, restStart }) =>
        type === receiver.type && annotation === receiver.annotation && restStart === receiver.restStart &&
        sameBindings(bindings, receiver.bindings))) return;
      if (scanned) scanned.push(receiver);
      else scannedPatterns.set(pattern, [receiver]);

      if (ts.isObjectBindingPattern(pattern)) {
        for (const element of pattern.elements) {
          if (element.dotDotDotToken) continue;
          const name = element.propertyName ?? (ts.isIdentifier(element.name) ? element.name : undefined);
          readNamedMember(receiver, name, element.name);
        }
      } else if (ts.isObjectLiteralExpression(pattern)) {
        for (const property of pattern.properties) {
          if (ts.isPropertyAssignment(property)) readNamedMember(receiver, property.name, property.initializer);
          if (ts.isShorthandPropertyAssignment(property)) readNamedMember(receiver, property.name);
        }
      } else {
        for (const [index, element] of pattern.elements.entries()) {
          if (ts.isOmittedExpression(element)) continue;
          const binding = ts.isBindingElement(element);
          const spread = ts.isSpreadElement(element);
          const target = binding ? element.name : spread ? element.expression : element;
          if (spread || (binding && element.dotDotDotToken)) {
            const restPattern = asPattern(target);
            const restStart = (receiver.restStart ?? 0) + index;
            if (restPattern) readPattern(restPattern, { ...receiver, restStart });
          } else {
            readKey(receiver, String(index), target);
          }
        }
      }
    }

    function readBindingDefault(element: ts.BindingElement): void {
      const pattern = element.initializer && asPattern(element.name);
      if (pattern && element.initializer) readPattern(pattern, receiverOf(element.initializer));
    }

    function visitMember(node: MemberAccess): void {
      if (members.size) {
        const access = accessOf(node);
        if (ts.isPropertyAccessExpression(node)) {
          recordMember(checker.getSymbolAtLocation(node.name), access);
        } else {
          const receiver = checker.getNonNullableType(checker.getTypeAtLocation(node.expression));
          for (const key of keysOf(node.argumentExpression)) {
            recordMember(checker.getPropertyOfType(receiver, key), access);
          }
        }
      }
      visit(node.expression);
      if (ts.isElementAccessExpression(node)) visit(node.argumentExpression);
    }

    function visit(node: ts.Node): void {
      if (ts.isTypeNode(node)) return;
      if (ts.isClassElement(node)) {
        if (node.name && ts.isComputedPropertyName(node.name)) visit(node.name.expression);
        const fn = classMemberFunction(node);
        if (fn) visit(fn.body);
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
      if (members.size && ts.isBindingElement(node)) readBindingDefault(node);
      if (members.size && ts.isVariableDeclaration(node)) {
        const pattern = asPattern(node.name);
        if (pattern) {
          const annotation = node.type ?? (node.initializer && sourceAnnotation(node.initializer));
          readPattern(pattern, { type: checker.getTypeAtLocation(pattern), annotation });
        }
      }
      if (members.size && ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        const pattern = asPattern(node.left);
        if (pattern) readPattern(pattern, receiverOf(node.right));
      }
      // For-of can supply a class instance as an element. For-in only supplies string keys.
      if (members.size && ts.isForOfStatement(node)) {
        const target = ts.isVariableDeclarationList(node.initializer)
          ? node.initializer.declarations[0]?.name : node.initializer;
        const pattern = target && asPattern(target);
        if (pattern) {
          const receiver = receiverOf(node.expression);
          forEachElement(receiver.type, type => readPattern(pattern, { type }));
          for (const annotation of elementAnnotations(receiver.annotation, receiver.type)) {
            readPattern(pattern, annotatedReceiver(annotation, receiver.bindings));
          }
        }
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
