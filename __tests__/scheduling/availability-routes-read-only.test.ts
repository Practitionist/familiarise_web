/** @vitest-environment node */

/**
 * An expert's hours are written by the Availability page's whole-schedule save,
 * by onboarding and by the zone conversion. Every other route under
 * app/api/scheduling/availability only reads, so a row-by-row write cannot return.
 */
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

const ROUTES_DIR = path.join(
  process.cwd(),
  "app",
  "api",
  "scheduling",
  "availability",
);

const EXPECTED_EXPORTS: Record<string, string[]> = {
  "custom/[id]/route.ts": ["GET"],
  "weekly/[id]/route.ts": ["GET"],
  "weekly/route.ts": ["GET"],
  "weekly/zone/route.ts": ["POST"],
};

/** Next serves a route from any of its page extensions. */
const ROUTE_FILE = /^route\.(?:jsx?|tsx?)$/;

function routeFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return routeFiles(full);
    return ROUTE_FILE.test(entry.name) ? [full] : [];
  });
}

function hasModifier(statement: ts.Statement, kind: ts.SyntaxKind): boolean {
  if (!ts.canHaveModifiers(statement)) return false;
  return (ts.getModifiers(statement) ?? []).some(
    (modifier) => modifier.kind === kind,
  );
}

function boundNames(name: ts.BindingName): string[] {
  if (ts.isIdentifier(name)) return [name.text];
  return name.elements.flatMap((element) =>
    ts.isBindingElement(element) ? boundNames(element.name) : [],
  );
}

function exportDeclarationKeys(statement: ts.ExportDeclaration): string[] {
  if (statement.isTypeOnly) return [];
  const clause = statement.exportClause;
  if (!clause) return ["*"];
  if (!ts.isNamedExports(clause)) return [clause.name.text];
  return clause.elements
    .filter((element) => !element.isTypeOnly)
    .map((element) => element.name.text);
}

function declarationKeys(statement: ts.Statement): string[] {
  if (
    !hasModifier(statement, ts.SyntaxKind.ExportKeyword) ||
    hasModifier(statement, ts.SyntaxKind.DeclareKeyword)
  ) {
    return [];
  }
  if (hasModifier(statement, ts.SyntaxKind.DefaultKeyword)) return ["default"];
  if (ts.isVariableStatement(statement)) {
    return statement.declarationList.declarations.flatMap((declaration) =>
      boundNames(declaration.name),
    );
  }
  const named =
    ts.isFunctionDeclaration(statement) ||
    ts.isClassDeclaration(statement) ||
    ts.isEnumDeclaration(statement);
  return named && statement.name ? [statement.name.text] : [];
}

/**
 * The keys a module exports at run time, which is what Next reads a handler
 * from. Types are erased, a default export's key is "default", and a re-export
 * of a whole module counts as "*".
 */
function runtimeExports(fileName: string, text: string): string[] {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest);
  return source.statements
    .flatMap((statement) => {
      if (ts.isExportAssignment(statement)) return ["default"];
      if (ts.isExportDeclaration(statement)) {
        return exportDeclarationKeys(statement);
      }
      return declarationKeys(statement);
    })
    .sort();
}

describe("the availability routes", () => {
  const found = Object.fromEntries(
    routeFiles(ROUTES_DIR).map((file) => [
      path.relative(ROUTES_DIR, file).split(path.sep).join("/"),
      runtimeExports(file, fs.readFileSync(file, "utf8")),
    ]),
  );

  it("are the three reads and the zone conversion, and nothing else", () => {
    expect(found).toEqual(EXPECTED_EXPORTS);
  });
});

describe("the route scanner", () => {
  it("scans every extension Next serves a route from", () => {
    const names = [
      "route.ts",
      "route.tsx",
      "route.js",
      "route.jsx",
      "route.test.ts",
      "routes.ts",
    ];
    expect(names.filter((name) => ROUTE_FILE.test(name))).toEqual([
      "route.ts",
      "route.tsx",
      "route.js",
      "route.jsx",
    ]);
  });

  const CASES: [string, string, string[]][] = [
    ["a function declaration", "export async function GET() {}", ["GET"]],
    ["a const", "export const POST = handler;", ["POST"]],
    [
      "a destructured const",
      "export const { GET, POST: PUT } = handlers;",
      ["GET", "PUT"],
    ],
    ["an export list", "const a = handler; export { a as PATCH };", ["PATCH"]],
    ["a re-export", 'export { DELETE } from "./handlers";', ["DELETE"]],
    ["a whole-module re-export", 'export * from "./handlers";', ["*"]],
    [
      "a default function as default, whatever its name",
      "export default async function GET() {}",
      ["default"],
    ],
    ["a default expression", "export default handler;", ["default"]],
    ["no key for a type-only export list", "export type { GET };", []],
    ["no key for a type-only specifier", "export { type GET };", []],
    ["no key for a type alias", "export type GET = () => Response;", []],
    [
      "no key for an ambient declaration",
      "export declare function GET(): Response;",
      [],
    ],
  ];

  it.each(CASES)("reads %s", (_kind, text, expected) => {
    expect(runtimeExports("route.ts", text)).toEqual(expected);
  });
});
