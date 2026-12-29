/** Follows a function through the functions it calls, by reading the source, for the suites that check every route. */

import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";

import ts from "typescript";

const ROOT = path.join(__dirname, "..", "..");

export const repoPath = (file: string) =>
  path.relative(ROOT, file).split(path.sep).join("/");

interface Module {
  /** Top-level functions, classes and variables by name. */
  declarations: Map<string, ts.Node>;
  /** Local name to the file and name it comes from; only files of this repo. */
  imports: Map<string, { file: string; name: string }>;
  /** Exported name to the local or imported one behind it. */
  exports: Map<string, string>;
  isServerActions: boolean;
}

function resolveFile(from: string, specifier: string): string | null {
  const base = specifier.startsWith("@/")
    ? path.join(ROOT, specifier.slice(2))
    : specifier.startsWith(".")
      ? path.resolve(path.dirname(from), specifier)
      : null;
  if (!base) return null;
  return (
    [`${base}.ts`, `${base}.tsx`, path.join(base, "index.ts")].find((file) =>
      existsSync(file),
    ) ?? null
  );
}

const isExported = (node: ts.Statement) =>
  ts.canHaveModifiers(node) &&
  (ts.getModifiers(node) ?? []).some(
    (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
  );

const modules = new Map<string, Module>();

export function moduleOf(file: string): Module {
  const known = modules.get(file);
  if (known) return known;
  const source = ts.createSourceFile(
    file,
    readFileSync(file, "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const parsed: Module = {
    declarations: new Map(),
    imports: new Map(),
    exports: new Map(),
    isServerActions: /^\s*["']use server["']/.test(source.text),
  };
  const declare = (name: string, node: ts.Node, exported: boolean) => {
    parsed.declarations.set(name, node);
    if (exported) parsed.exports.set(name, name);
  };
  for (const statement of source.statements) {
    if (
      (ts.isFunctionDeclaration(statement) ||
        ts.isClassDeclaration(statement)) &&
      statement.name
    ) {
      declare(statement.name.text, statement, isExported(statement));
    } else if (ts.isVariableStatement(statement)) {
      for (const variable of statement.declarationList.declarations) {
        if (ts.isIdentifier(variable.name)) {
          declare(variable.name.text, variable, isExported(statement));
        }
      }
    } else if (
      ts.isImportDeclaration(statement) &&
      ts.isStringLiteral(statement.moduleSpecifier)
    ) {
      const from = resolveFile(file, statement.moduleSpecifier.text);
      const named = statement.importClause?.namedBindings;
      if (from && named && ts.isNamedImports(named)) {
        for (const { name, propertyName } of named.elements) {
          parsed.imports.set(name.text, {
            file: from,
            name: (propertyName ?? name).text,
          });
        }
      }
    } else if (
      ts.isExportDeclaration(statement) &&
      statement.exportClause &&
      ts.isNamedExports(statement.exportClause)
    ) {
      const from =
        statement.moduleSpecifier &&
        ts.isStringLiteral(statement.moduleSpecifier)
          ? resolveFile(file, statement.moduleSpecifier.text)
          : null;
      for (const { name, propertyName } of statement.exportClause.elements) {
        const local = (propertyName ?? name).text;
        parsed.exports.set(name.text, local);
        if (from) parsed.imports.set(local, { file: from, name: local });
      }
    }
  }
  modules.set(file, parsed);
  return parsed;
}

/** A role in a query names who is told; a role in a comparison decides who may act. */
const isCompared = (node: ts.StringLiteral) =>
  ts.isBinaryExpression(node.parent) &&
  [
    ts.SyntaxKind.EqualsEqualsEqualsToken,
    ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ].includes(node.parent.operatorToken.kind);

/** Every identifier and compared string the function uses, its callees' included, up to `maxHops` files away. A skipped file is named but not entered. `label` adds a name for a node it recognises. */
export function namesReachedFrom(
  file: string,
  entry: string,
  {
    maxHops,
    isSkipped,
    label,
  }: {
    maxHops: number;
    isSkipped: (repoFile: string) => boolean;
    label?: (node: ts.Node) => string | null;
  },
): Set<string> {
  const names = new Set<string>();
  const seen = new Map<string, number>();
  const follow = (inFile: string, name: string, hopsLeft: number) => {
    const key = `${inFile}#${name}`;
    if ((seen.get(key) ?? -1) >= hopsLeft) return;
    seen.set(key, hopsLeft);
    const parsed = moduleOf(inFile);
    const local = parsed.exports.get(name) ?? name;
    const declaration = parsed.declarations.get(local);
    const imported = parsed.imports.get(local);
    if (declaration) visit(inFile, declaration, hopsLeft);
    else if (imported && hopsLeft > 0) {
      if (isSkipped(repoPath(imported.file))) return;
      follow(imported.file, imported.name, hopsLeft - 1);
    }
  };
  const visit = (inFile: string, node: ts.Node, hopsLeft: number): void => {
    if (ts.isTypeNode(node)) return;
    if (ts.isStringLiteral(node) && isCompared(node))
      names.add(`"${node.text}"`);
    const labelled = label?.(node);
    if (labelled) names.add(labelled);
    if (ts.isIdentifier(node)) {
      names.add(node.text);
      const isMember =
        ts.isPropertyAccessExpression(node.parent) && node.parent.name === node;
      if (!isMember) follow(inFile, node.text, hopsLeft);
    }
    ts.forEachChild(node, (child) => visit(inFile, child, hopsLeft));
  };
  follow(file, entry, maxHops);
  return names;
}

export const filesUnder = (dir: string, wanted: (file: string) => boolean) =>
  readdirSync(path.join(ROOT, dir), { recursive: true, encoding: "utf8" })
    .map((file) => path.join(ROOT, dir, file))
    .filter(wanted);
