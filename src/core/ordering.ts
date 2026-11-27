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
// A terminating default can refer to its own alias at a distinct reference site.
type ExpansionTrace = ReadonlySet<ts.TypeReferenceNode | ts.ExpressionWithTypeArguments>;

interface BindingTrace {
  origins: WeakMap<PatternReceiver, ExpansionTrace>;
  caller: ExpansionTrace;
  declaration: ExpansionTrace;
}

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

  function elementReceivers(receiver: PatternReceiver, index?: number): PatternReceiver[] {
    const flow = checker.getNonNullableType(receiver.type);
    const origins = new WeakMap<PatternReceiver, ExpansionTrace>();
    const following = new Set<PatternReceiver>();
    const rootTrace: ExpansionTrace = new Set();

    function collect(
      type: ts.TypeNode | undefined,
      bindings: TypeBindings | undefined,
      expanding: ExpansionTrace,
    ): PatternReceiver[] {
      if (!type) return [];
      if (ts.isParenthesizedTypeNode(type) || ts.isOptionalTypeNode(type) ||
          (ts.isTypeOperatorNode(type) && type.operator === ts.SyntaxKind.ReadonlyKeyword)) {
        return collect(type.type, bindings, expanding);
      }
      if (ts.isUnionTypeNode(type)) {
        return type.types.filter((part) => matchesFlow(part, flow)).flatMap((part) => collect(part, bindings, expanding));
      }
      if (ts.isArrayTypeNode(type)) return [annotatedReceiver(type.elementType, bindings)];
      if (ts.isTupleTypeNode(type)) {
        if (checker.isTupleType(flow) && !matchesFlow(type, flow)) return [];
        return type.elements.flatMap((part, position) => {
          if (ts.isRestTypeNode(part) || (ts.isNamedTupleMember(part) && part.dotDotDotToken)) {
            return index === undefined || index >= position ? collect(part.type, bindings, expanding) : [];
          }
          return index === undefined || index === position
            ? [annotatedReceiver(ts.isNamedTupleMember(part) ? part.type : part, bindings)] : [];
        });
      }
      if (ts.isTypeReferenceNode(type) && ts.isIdentifier(type.typeName)) {
        const symbol = checker.getSymbolAtLocation(type.typeName);
        const argument = symbol && bindings?.get(symbol);
        if (argument?.annotation) {
          if (following.has(argument)) return [];
          following.add(argument);
          const elements = collect(argument.annotation, argument.bindings, origins.get(argument) ?? rootTrace);
          following.delete(argument);
          return elements;
        }
        const declarations = symbol?.declarations;
        if (!declarations?.length && (type.typeName.text === "Array" || type.typeName.text === "ReadonlyArray") &&
            type.typeArguments?.length === 1) return [annotatedReceiver(type.typeArguments[0], bindings)];
        if (!symbol || expanding.has(type)) return [];
        const declarationTrace = new Set(expanding).add(type);
        for (const declaration of declarations ?? []) {
          if (ts.isTypeAliasDeclaration(declaration)) {
            const scope = bindTypeParameters(declaration.typeParameters, type.typeArguments, bindings, {
              origins, caller: expanding, declaration: declarationTrace,
            });
            return collect(declaration.type, scope, declarationTrace);
          }
          if (ts.isTypeParameterDeclaration(declaration)) return collect(declaration.constraint, bindings, declarationTrace);
        }
      }
      return [];
    }
    return collect(receiver.annotation, receiver.bindings, rootTrace);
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

  function matchesFlow(annotation: ts.TypeNode, flow: ts.Type): boolean {
    const declared = checker.getTypeFromTypeNode(annotation);
    return checker.isTypeAssignableTo(declared, flow) || checker.isTypeAssignableTo(flow, declared);
  }

  function bindTypeParameters(
    parameters: readonly ts.TypeParameterDeclaration[] | undefined,
    argumentsOfType: readonly ts.TypeNode[] | undefined,
    bindings: TypeBindings | undefined,
    trace: BindingTrace,
  ): TypeBindings | undefined {
    if (!parameters?.length) return bindings;
    const mapped = new Map(bindings);
    for (const [index, parameter] of parameters.entries()) {
      const symbol = checker.getSymbolAtLocation(parameter.name);
      if (!symbol) continue;
      const argument = argumentsOfType?.[index];
      const value = argument ? annotatedReceiver(argument, bindings)
        : parameter.default ? annotatedReceiver(parameter.default, new Map(mapped)) : undefined;
      if (!value) continue;
      mapped.set(symbol, value);
      // Follow explicit arguments in the caller's expansion context. A default
      // belongs to the declaration and can itself be recursive.
      if (!trace.origins.has(value)) trace.origins.set(value, argument ? trace.caller : trace.declaration);
    }
    return mapped;
  }

  function annotationScopes(receiver: PatternReceiver, flow: ts.Type): (TypeBindings | undefined)[] {
    const scopes: (TypeBindings | undefined)[] = [];
    const origins = new WeakMap<PatternReceiver, ExpansionTrace>();
    const following = new Set<PatternReceiver>();
    const rootTrace: ExpansionTrace = new Set();

    function collect(
      annotation: ts.TypeNode | undefined,
      bindings: TypeBindings | undefined,
      expanding: ExpansionTrace,
    ): void {
      if (!annotation) {
        scopes.push(bindings);
      } else if (ts.isParenthesizedTypeNode(annotation) || ts.isOptionalTypeNode(annotation)) {
        collect(annotation.type, bindings, expanding);
      } else if (ts.isUnionTypeNode(annotation) || ts.isIntersectionTypeNode(annotation)) {
        for (const part of annotation.types) {
          if (matchesFlow(part, flow)) collect(part, bindings, expanding);
        }
      } else if (ts.isTypeReferenceNode(annotation)) {
        collectReference(annotation, checker.getSymbolAtLocation(annotation.typeName), bindings, expanding);
      } else {
        scopes.push(bindings);
      }
    }

    function collectReference(
      reference: ts.TypeReferenceNode | ts.ExpressionWithTypeArguments,
      symbol: ts.Symbol | undefined,
      bindings: TypeBindings | undefined,
      expanding: ExpansionTrace,
    ): void {
      if (!symbol) return;
      const bound = bindings?.get(symbol);
      if (bound?.annotation) {
        if (following.has(bound)) return;
        following.add(bound);
        collect(bound.annotation, bound.bindings, origins.get(bound) ?? rootTrace);
        following.delete(bound);
        return;
      }
      if (expanding.has(reference)) return;
      const declarationTrace = new Set(expanding).add(reference);
      const argumentsOfType = reference.typeArguments;
      const trace = { origins, caller: expanding, declaration: declarationTrace };
      for (const declaration of symbol.declarations ?? []) {
        if (ts.isTypeAliasDeclaration(declaration)) {
          const scope = bindTypeParameters(declaration.typeParameters, argumentsOfType, bindings, trace);
          collect(declaration.type, scope, declarationTrace);
        } else if (ts.isTypeParameterDeclaration(declaration)) {
          collect(declaration.constraint, bindings, declarationTrace);
        } else if (ts.isInterfaceDeclaration(declaration) || ts.isClassDeclaration(declaration)) {
          const scope = bindTypeParameters(declaration.typeParameters, argumentsOfType, bindings, trace);
          scopes.push(scope);
          for (const heritage of declaration.heritageClauses ?? []) {
            if (heritage.token !== ts.SyntaxKind.ExtendsKeyword) continue;
            for (const base of heritage.types) {
              const name = ts.isPropertyAccessExpression(base.expression) ? base.expression.name : base.expression;
              collectReference(base, checker.getSymbolAtLocation(name), scope, declarationTrace);
            }
          }
        }
      }
    }

    collect(receiver.annotation, receiver.bindings, rootTrace);
    return scopes.length ? scopes : [receiver.bindings];
  }

  function bindingsFor(type: ts.Type, receiver: PatternReceiver): readonly (TypeBindings | undefined)[] {
    const scopes = annotationScopes(receiver, type);
    if (!(type.flags & ts.TypeFlags.Object) || !((type as ts.ObjectType).objectFlags & ts.ObjectFlags.Reference)) {
      return scopes;
    }
    const reference = type as ts.TypeReference;
    const parameters = reference.target.typeParameters;
    if (!parameters?.length) return scopes;
    const argumentsOfType = checker.getTypeArguments(reference);
    return scopes.map((bindings) => {
      const added = new Map(bindings);
      for (const [index, parameter] of parameters.entries()) {
        const argument = argumentsOfType[index];
        if (!argument) continue;
        added.set(parameter.symbol, { ...bindings?.get(parameter.symbol), type: argument });
      }
      return added;
    });
  }

  function annotatedReceiver(annotation: ts.TypeNode, bindings: TypeBindings | undefined): PatternReceiver {
    if (bindings && ts.isTypeReferenceNode(annotation) && !annotation.typeArguments?.length) {
      const symbol = checker.getSymbolAtLocation(annotation.typeName);
      const argument = symbol && bindings.get(symbol);
      if (argument) return argument;
    }
    return { type: checker.getTypeFromTypeNode(annotation), annotation, bindings };
  }

  function declaringScopes(
    scopes: readonly (TypeBindings | undefined)[],
    declaration: ts.Declaration | undefined,
  ): readonly (TypeBindings | undefined)[] {
    for (let owner = declaration?.parent; owner; owner = owner.parent) {
      if (!ts.isClassDeclaration(owner) && !ts.isInterfaceDeclaration(owner) && !ts.isTypeAliasDeclaration(owner)) {
        continue;
      }
      if (!owner.typeParameters?.length) break;
      const parameters = owner.typeParameters.map(({ name }) => checker.getSymbolAtLocation(name));
      const bound = scopes.filter(scope => parameters.every(symbol => symbol && scope?.has(symbol)));
      if (bound.length) return bound;
      break;
    }
    return scopes;
  }

  function propertyReceivers(owner: PatternReceiver, key: string): { symbol?: ts.Symbol; receiver: PatternReceiver }[] {
    const result: { symbol?: ts.Symbol; receiver: PatternReceiver }[] = [];
    const type = checker.getNonNullableType(owner.type);
    for (const constituent of type.isUnion() ? type.types : [type]) {
      const symbol = checker.getPropertyOfType(constituent, key);
      const bindings = bindingsFor(constituent, owner);
      if (symbol) {
        const propertyType = checker.getTypeOfSymbol(symbol);
        const annotation = declaredType(symbol);
        for (const scope of declaringScopes(bindings, symbol.valueDeclaration)) {
          const declared = annotation ? annotatedReceiver(annotation, scope) : { bindings: scope };
          result.push({ symbol, receiver: { ...declared, type: propertyType } });
        }
      } else {
        for (const index of applicableIndexes(constituent, key)) {
          for (const scope of declaringScopes(bindings, index.declaration)) {
            const annotation = index.declaration?.type;
            const declared = annotation ? annotatedReceiver(annotation, scope) : { bindings: scope };
            result.push({ receiver: { ...declared, type: index.type } });
          }
        }
      }
    }
    return result;
  }

  function receiversOf(expression: ts.Expression): PatternReceiver[] {
    if (ts.isParenthesizedExpression(expression)) return receiversOf(expression.expression);
    const type = checker.getTypeAtLocation(expression);
    const fallback = { type, annotation: sourceAnnotation(expression) };
    if (!ts.isPropertyAccessExpression(expression) && !ts.isElementAccessExpression(expression)) return [fallback];
    const keys = ts.isPropertyAccessExpression(expression) ? [expression.name.text] : keysOf(expression.argumentExpression);
    const candidates = receiversOf(expression.expression).flatMap(owner =>
      keys.flatMap(key => propertyReceivers(owner, key).map(({ receiver }) => receiver)));
    const compatible = candidates.flatMap((receiver) => {
      if (checker.isTypeAssignableTo(type, receiver.type)) return [{ ...receiver, type }];
      return checker.isTypeAssignableTo(receiver.type, type) ? [receiver] : [];
    });
    return compatible.length ? compatible : [fallback];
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
      for (const { symbol, receiver: property } of propertyReceivers(receiver, key)) {
        recordMember(symbol, "read");
        if (pattern) readPattern(pattern, property);
      }
      if (!pattern) return;
      const position = numericKey(key);
      if (position !== undefined && Number.isSafeInteger(position) && position >= 0) {
        for (const element of elementReceivers(receiver, position)) {
          readPattern(pattern, element);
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
      if (pattern && element.initializer) {
        for (const receiver of receiversOf(element.initializer)) readPattern(pattern, receiver);
      }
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
          if (node.type || !node.initializer) {
            readPattern(pattern, { type: checker.getTypeAtLocation(pattern), annotation: node.type });
          }
          if (node.initializer) {
            for (const receiver of receiversOf(node.initializer)) readPattern(pattern, receiver);
          }
        }
      }
      if (members.size && ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        const pattern = asPattern(node.left);
        if (pattern) for (const receiver of receiversOf(node.right)) readPattern(pattern, receiver);
      }
      // For-of can supply a class instance as an element. For-in only supplies string keys.
      if (members.size && ts.isForOfStatement(node)) {
        const target = ts.isVariableDeclarationList(node.initializer)
          ? node.initializer.declarations[0]?.name : node.initializer;
        const pattern = target && asPattern(target);
        if (pattern) {
          for (const receiver of receiversOf(node.expression)) {
            forEachElement(receiver.type, type => readPattern(pattern, { type }));
            for (const element of elementReceivers(receiver)) {
              readPattern(pattern, element);
            }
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
