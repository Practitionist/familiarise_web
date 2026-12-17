/** @jest-environment node */

/**
 * An expert's hours are written by the Availability page's whole-schedule save,
 * by onboarding and by the zone conversion. Every other route under
 * app/api/scheduling/availability only reads, so a row-by-row write cannot return.
 */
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

function routeFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return routeFiles(full);
    return /^route\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

function isExported(statement: ts.Statement): boolean {
  if (!ts.canHaveModifiers(statement)) return false;
  return (ts.getModifiers(statement) ?? []).some(
    (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
  );
}

/** Every name a module exports; a re-export of a whole module counts as "*". */
function exportedNames(file: string): string[] {
  const source = ts.createSourceFile(
    file,
    fs.readFileSync(file, "utf8"),
    ts.ScriptTarget.Latest,
  );
  const names: string[] = [];
  for (const statement of source.statements) {
    if (ts.isExportAssignment(statement)) {
      names.push("default");
    } else if (ts.isExportDeclaration(statement)) {
      const clause = statement.exportClause;
      if (clause && ts.isNamedExports(clause)) {
        names.push(...clause.elements.map((element) => element.name.text));
      } else {
        names.push("*");
      }
    } else if (!isExported(statement)) {
      continue;
    } else if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        names.push(declaration.name.getText(source));
      }
    } else if (
      (ts.isFunctionDeclaration(statement) ||
        ts.isClassDeclaration(statement)) &&
      statement.name
    ) {
      names.push(statement.name.text);
    }
  }
  return names.sort();
}

describe("the availability routes", () => {
  const found = Object.fromEntries(
    routeFiles(ROUTES_DIR).map((file) => [
      path.relative(ROUTES_DIR, file).split(path.sep).join("/"),
      exportedNames(file),
    ]),
  );

  it("are the three reads and the zone conversion, and nothing else", () => {
    expect(found).toEqual(EXPECTED_EXPORTS);
  });
});
