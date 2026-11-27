import assert from "node:assert/strict";
import ts from "typescript";

type TokenClass =
  | "comment" | "identifier" | "jsx-tag" | "keyword" | "number"
  | "operator" | "punctuation" | "string" | "type";
type NameClass = "jsx-tag" | "type";

const entities = new Map<string, string>([
  ["&", "&amp;"],
  ["<", "&lt;"],
  [">", "&gt;"],
  ['"', "&quot;"],
  ["'", "&#39;"],
  ["\r", "&#13;"],
]);
const decodedEntities = new Map<string, string>(
  Array.from(entities, ([character, entity]) => [entity, character]),
);

function escapeText(text: string): string {
  // HTML parsers normalize literal carriage returns, including those in <pre>.
  return text.replace(/[&<>"'\r]/g, (character) => entities.get(character) ?? character);
}

function tokenClass(kind: ts.SyntaxKind, nameClass?: NameClass): TokenClass | undefined {
  const k = ts.SyntaxKind;
  switch (kind) {
    case k.SingleLineCommentTrivia:
    case k.MultiLineCommentTrivia:
    case k.ShebangTrivia:
    case k.ConflictMarkerTrivia:
      return "comment";
    case k.Identifier:
    case k.PrivateIdentifier:
      return nameClass ?? "identifier";
    case k.ThisKeyword:
      return nameClass === "jsx-tag" ? nameClass : "keyword";
    case k.NumericLiteral:
    case k.BigIntLiteral:
      return "number";
    case k.StringLiteral:
    case k.RegularExpressionLiteral:
    case k.NoSubstitutionTemplateLiteral:
    case k.TemplateHead:
    case k.TemplateMiddle:
    case k.TemplateTail:
      return "string";
    case k.DotToken:
    case k.ColonToken:
      return nameClass === "jsx-tag" ? nameClass : "punctuation";
    case k.QuestionDotToken:
    case k.QuestionQuestionToken:
      return "operator";
    default:
      if (kind >= k.FirstKeyword && kind <= k.LastKeyword) return "keyword";
      if ((kind >= k.LessThanToken && kind <= k.BarBarToken) ||
        (kind >= k.FirstAssignment && kind <= k.LastAssignment)) return "operator";
      if (kind >= k.FirstPunctuation && kind <= k.LastPunctuation) return "punctuation";
      return undefined;
  }
}

function isDottedName(node: ts.Node): boolean {
  return ts.isIdentifier(node) || (ts.isPropertyAccessExpression(node) && isDottedName(node.expression));
}

function nameClassForChild(parent: ts.Node, child: ts.Node): NameClass | undefined {
  if (ts.isJsxOpeningElement(parent) || ts.isJsxSelfClosingElement(parent) || ts.isJsxClosingElement(parent)) {
    if (child === parent.tagName) return "jsx-tag";
  }
  if (ts.isTypeReferenceNode(parent) && child === parent.typeName) return "type";
  if (ts.isImportTypeNode(parent) && !parent.isTypeOf && child === parent.qualifier) return "type";
  if (ts.isExpressionWithTypeArguments(parent) && ts.isHeritageClause(parent.parent) &&
    child === parent.expression && isDottedName(child)) return "type";
  if ((ts.isTypeParameterDeclaration(parent) || ts.isInterfaceDeclaration(parent) ||
    ts.isTypeAliasDeclaration(parent) || ts.isClassLike(parent) || ts.isEnumDeclaration(parent)) &&
    child === parent.name) return "type";
  return undefined;
}

function hasParseError(node: ts.Node): boolean {
  return (node.flags & ts.NodeFlags.ThisNodeHasError) !== 0 ||
    ts.forEachChild(node, (child) => hasParseError(child) ? true : undefined) === true;
}

function parseSnippet(source: string, isTsx: boolean, isClassMember: boolean) {
  const fileName = isTsx ? "snippet.tsx" : "snippet.ts";
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  if (isClassMember || hasParseError(file)) {
    // Samplers can extract a method or property that needs a class context to parse.
    const prefix = "class Snippet {\n";
    const wrapped = ts.createSourceFile(fileName, `${prefix}${source}\n}`, ts.ScriptTarget.Latest, true);
    const [declaration] = wrapped.statements;
    if (wrapped.statements.length === 1 && ts.isClassDeclaration(declaration) &&
      declaration.members.length === 1 && !hasParseError(wrapped)) {
      const [member] = declaration.members;
      if (member.end <= prefix.length + source.length) {
        return { file: wrapped, root: member, offset: prefix.length };
      }
    }
  }
  return { file, root: file, offset: 0 };
}

export function highlightTypeScriptToHtml(source: string, isTsx = false): string {
  return highlightSnippet(source, isTsx, false);
}

export function highlightClassMemberToHtml(source: string, isTsx = false): string {
  return highlightSnippet(source, isTsx, true);
}

function highlightSnippet(source: string, isTsx: boolean, isClassMember: boolean): string {
  const { file, root, offset } = parseSnippet(source, isTsx, isClassMember);
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, file.languageVariant);
  const chunks: string[] = [];
  let cursor = 0;

  function emit(start: number, end: number, style?: TokenClass): void {
    const text = escapeText(source.slice(start, end));
    chunks.push(style ? `<span class="tok-${style}">${text}</span>` : text);
  }

  function emitGap(end: number, nameClass?: NameClass): void {
    if (cursor >= end) return;
    // The AST leaves out trivia and can leave gaps when recovering from syntax errors.
    scanner.setText(source, cursor, end - cursor);
    for (let kind = scanner.scan(); kind !== ts.SyntaxKind.EndOfFileToken; kind = scanner.scan()) {
      const tokenEnd = Math.min(scanner.getTextPos(), end);
      if (tokenEnd <= cursor) break;
      emit(cursor, tokenEnd, tokenClass(kind, nameClass));
      cursor = tokenEnd;
      if (cursor === end) return;
    }
    emit(cursor, end);
    cursor = end;
  }

  function visit(node: ts.Node, nameClass?: NameClass): void {
    if (ts.isJSDoc(node)) return;
    if (node.kind > ts.SyntaxKind.LastToken) {
      ts.forEachChild(node, (child) => visit(child, nameClass ?? nameClassForChild(node, child)));
      return;
    }
    // JSX text may start with whitespace or comment-like text that is literal content.
    const start = (ts.isJsxText(node) ? node.pos : node.getStart(file)) - offset;
    const end = node.end - offset;
    if (start >= end || end <= cursor) return;
    emitGap(start, nameClass === "jsx-tag" ? nameClass : undefined);
    const style = ts.isTypeNode(node) ? "type" : tokenClass(node.kind, nameClass);
    emit(cursor, end, style);
    cursor = end;
  }

  visit(root);
  emitGap(source.length);
  const html = chunks.join("");
  const restored = html.replace(/<span class="tok-[a-z-]+">|<\/span>|&(?:amp|lt|gt|quot|#39|#13);|[<&]/g, (part) => {
    assert(part.length > 1, "Highlighted source contains unescaped HTML");
    return decodedEntities.get(part) ?? "";
  });
  assert(restored === source, "Highlighted text must match its source exactly");
  return html;
}
