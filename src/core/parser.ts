import { extname, resolve } from "node:path";
import ts from "typescript";

export interface ParsedSource {
  source: ts.SourceFile;
  checker: ts.TypeChecker;
}

/** Bind one source file without loading its imports, libraries, or ambient types. */
export function parseSource(filePath: string, sourceText: string): ParsedSource {
  const file = resolve(filePath).replaceAll("\\", "/");
  const options: ts.CompilerOptions = { noResolve: true, noLib: true, types: [] };
  const kind = extname(file).toLowerCase() === ".tsx" ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const source = ts.createSourceFile(file, sourceText, ts.ScriptTarget.Latest, true, kind);
  const host = ts.createCompilerHost(options);
  host.getSourceFile = (name) => name === file ? source : undefined;
  host.fileExists = (name) => name === file;
  host.readFile = (name) => name === file ? sourceText : undefined;
  const program = ts.createProgram([file], options, host);
  return { source, checker: program.getTypeChecker() };
}
