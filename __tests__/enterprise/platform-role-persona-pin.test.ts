/**
 * @vitest-environment node
 */

/**
 * A persona is a profile row (`personasOf()` in lib/auth/personas.ts), never a
 * platform-role value: no code compares a user's role with CONSULTANT or
 * LEARNER. The check walks the TypeScript syntax tree, so a destructured
 * `role`, `user["role"]` and a comparison split over lines are all seen.
 * A membership's side is its `persona`, never its organisation role: a
 * membership's `.role` compared with EXPERT or LEARNER matches too. Event
 * roles (participant, initiator, uploader) are another axis and do not match.
 */

import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative } from "path";
import ts from "typescript";

const ROOTS = ["app", "lib", "components", "hooks", "utils", "actions"];

/**
 * What may still read a persona from a role: a whole file, or one function as
 * `file#function`. Empty since the schema split; keep it that way.
 */
const ALLOWLIST: Record<string, string> = {};

/** Receivers whose `.role` is the platform role of a user. */
const USER_RECEIVERS = new Set([
  "user",
  "viewer",
  "userDetails",
  "current",
  "existing",
  "account",
  "targetUser",
  "sessionUser",
]);
/** Variables that hold a user's platform role. */
const ROLE_VARIABLES = new Set([
  "appRole",
  "userRole",
  "platformRole",
  "viewerRole",
]);
const PERSONA_WORDS = new Set(["CONSULTANT", "LEARNER"]);
/** Receivers whose `.role` is an organisation role. */
const MEMBERSHIP_RECEIVERS = new Set(["membership", "member", "m", "current"]);
const MEMBERSHIP_PERSONA_WORDS = new Set(["EXPERT", "LEARNER"]);

function isMembershipRoleAccess(node: ts.Expression): boolean {
  const expr = unwrap(node);
  return (
    ts.isPropertyAccessExpression(expr) &&
    expr.name.text === "role" &&
    MEMBERSHIP_RECEIVERS.has(tailName(expr.expression) ?? "")
  );
}

function isMembershipPersonaLiteral(node: ts.Expression): boolean {
  const expr = unwrap(node);
  return (
    ts.isStringLiteralLike(expr) && MEMBERSHIP_PERSONA_WORDS.has(expr.text)
  );
}
const ENUMS = new Set(["PlatformRole", "UserRole"]);
const EQUALITY = new Set([
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
]);

function unwrap(node: ts.Expression): ts.Expression {
  let current = node;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isAsExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

/** The last name of a receiver: `session?.user` is "user", `viewer` is "viewer". */
function tailName(node: ts.Expression): string | null {
  const expr = unwrap(node);
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
  if (
    ts.isElementAccessExpression(expr) &&
    ts.isStringLiteralLike(expr.argumentExpression)
  ) {
    return expr.argumentExpression.text;
  }
  return null;
}

function isUserReceiver(node: ts.Expression): boolean {
  const name = tailName(node);
  return name !== null && USER_RECEIVERS.has(name);
}

/** `role` names bound by destructuring a user: `const { role } = session.user`. */
function destructuredRoleNames(file: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  const visit = (node: ts.Node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isObjectBindingPattern(node.name) &&
      node.initializer &&
      isUserReceiver(node.initializer)
    ) {
      for (const element of node.name.elements) {
        const property = element.propertyName ?? element.name;
        if (
          ts.isIdentifier(property) &&
          property.text === "role" &&
          ts.isIdentifier(element.name)
        ) {
          names.add(element.name.text);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return names;
}

function isRoleAccess(node: ts.Expression, roleNames: Set<string>): boolean {
  const expr = unwrap(node);
  if (ts.isIdentifier(expr)) {
    return ROLE_VARIABLES.has(expr.text) || roleNames.has(expr.text);
  }
  if (ts.isPropertyAccessExpression(expr) && expr.name.text === "role") {
    return isUserReceiver(expr.expression);
  }
  if (
    ts.isElementAccessExpression(expr) &&
    ts.isStringLiteralLike(expr.argumentExpression) &&
    expr.argumentExpression.text === "role"
  ) {
    return isUserReceiver(expr.expression);
  }
  // `user.role.toLowerCase()` and the like.
  if (
    ts.isCallExpression(expr) &&
    ts.isPropertyAccessExpression(expr.expression)
  ) {
    return isRoleAccess(expr.expression.expression, roleNames);
  }
  return false;
}

function isPersonaEnumMember(node: ts.Node): boolean {
  return (
    ts.isPropertyAccessExpression(node) &&
    ts.isIdentifier(node.expression) &&
    ENUMS.has(node.expression.text) &&
    PERSONA_WORDS.has(node.name.text)
  );
}

function isPersonaLiteral(node: ts.Expression): boolean {
  const expr = unwrap(node);
  if (ts.isStringLiteralLike(expr)) return PERSONA_WORDS.has(expr.text);
  return isPersonaEnumMember(expr);
}

function enclosingFunction(node: ts.Node): string | null {
  for (let at: ts.Node | undefined = node.parent; at; at = at.parent) {
    if (
      (ts.isFunctionDeclaration(at) || ts.isMethodDeclaration(at)) &&
      at.name
    ) {
      return at.name.getText();
    }
    if (
      ts.isVariableDeclaration(at) &&
      ts.isIdentifier(at.name) &&
      at.initializer &&
      (ts.isArrowFunction(at.initializer) ||
        ts.isFunctionExpression(at.initializer))
    ) {
      return at.name.text;
    }
  }
  return null;
}

interface Hit {
  fn: string | null;
  line: number;
}

/** Every place the source reads a persona from the platform role. */
function personaReads(source: string, fileName = "x.tsx"): Hit[] {
  const file = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
    fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const roleNames = destructuredRoleNames(file);
  const hits: Hit[] = [];
  // Enum members already counted as one side of a comparison or a case.
  const counted = new Set<ts.Node>();
  const count = (expr: ts.Expression) => counted.add(unwrap(expr));
  const hit = (node: ts.Node) =>
    hits.push({
      fn: enclosingFunction(node),
      line: file.getLineAndCharacterOfPosition(node.getStart()).line + 1,
    });

  const visit = (node: ts.Node) => {
    if (isPersonaEnumMember(node)) {
      if (!counted.has(node)) hit(node);
    } else if (
      ts.isBinaryExpression(node) &&
      EQUALITY.has(node.operatorToken.kind) &&
      ((isRoleAccess(node.left, roleNames) && isPersonaLiteral(node.right)) ||
        (isRoleAccess(node.right, roleNames) && isPersonaLiteral(node.left)))
    ) {
      count(node.left);
      count(node.right);
      hit(node);
    } else if (
      ts.isBinaryExpression(node) &&
      EQUALITY.has(node.operatorToken.kind) &&
      ((isMembershipRoleAccess(node.left) &&
        isMembershipPersonaLiteral(node.right)) ||
        (isMembershipRoleAccess(node.right) &&
          isMembershipPersonaLiteral(node.left)))
    ) {
      hit(node);
    } else if (
      ts.isSwitchStatement(node) &&
      isRoleAccess(node.expression, roleNames) &&
      node.caseBlock.clauses.some(
        (c) => ts.isCaseClause(c) && isPersonaLiteral(c.expression),
      )
    ) {
      for (const clause of node.caseBlock.clauses) {
        if (ts.isCaseClause(clause)) count(clause.expression);
      }
      hit(node);
    } else if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "includes" &&
      ts.isArrayLiteralExpression(unwrap(node.expression.expression)) &&
      node.arguments.some((a) => isRoleAccess(a, roleNames))
    ) {
      const list = unwrap(node.expression.expression);
      if (
        ts.isArrayLiteralExpression(list) &&
        list.elements.some(
          (e) =>
            ts.isStringLiteralLike(e) &&
            PERSONA_WORDS.has(e.text.toUpperCase()),
        )
      ) {
        hit(node);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return hits;
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      return name === "node_modules" || name === "__tests__"
        ? []
        : sourceFiles(path);
    }
    return /\.(ts|tsx)$/.test(name) && !/\.(test|d)\.tsx?$/.test(name)
      ? [path]
      : [];
  });
}

/** `file` or `file#function` for each hit, with its line. */
const offenders = new Map<string, number[]>();
for (const root of ROOTS) {
  for (const path of sourceFiles(join(process.cwd(), root))) {
    const file = relative(process.cwd(), path);
    for (const { fn, line } of personaReads(readFileSync(path, "utf8"), path)) {
      const key = fn && `${file}#${fn}` in ALLOWLIST ? `${file}#${fn}` : file;
      offenders.set(key, [...(offenders.get(key) ?? []), line]);
    }
  }
}

describe("no code reads a persona from the platform role", () => {
  it.each([
    ['if (session.user.role === "CONSULTANT") {}'],
    ["const ok = user?.role !== PlatformRole.LEARNER;"],
    ['const a = "LEARNER" === viewer.role;'],
    ['const isExpert = appRole === "CONSULTANT";'],
    ['["consultant", "staff"].includes(session.user.role.toLowerCase());'],
    ['switch (user.role) { case "CONSULTANT": break; }'],
    // A destructured role.
    [
      'const { role, expertProfileId } = session.user;\nif (role === "CONSULTANT" && expertProfileId) {}',
    ],
    ['const { role: platform } = user;\nconst b = platform !== "LEARNER";'],
    // An element access.
    ['if (user["role"] === "LEARNER") {}'],
    // A comparison split over lines.
    ['if (\n  session?.user?.role ===\n    "CONSULTANT"\n) {}'],
    // A membership's side read from its organisation role.
    ['if (membership.role !== "LEARNER") {}'],
    ['const e = m.role === "EXPERT";'],
  ])("catches %j", (source) => {
    expect(personaReads(source)).toHaveLength(1);
  });

  it.each([
    ['if (p.role === "LEARNER") {}'],
    ['const a = open.initiatorRole === "CONSULTANT";'],
    ['if (membership.persona !== "LEARNER") {}'],
    ['// session.user.role === "CONSULTANT" used to be here'],
    // A bare `role` that no user was destructured into (an org role).
    ['function f(role: string) { return role === "LEARNER"; }'],
  ])("ignores %j", (source) => {
    expect(personaReads(source)).toEqual([]);
  });

  it("names the enclosing function, so an exception can be one function", () => {
    const source =
      'export function isFullyOnboarded(user: U) {\n  return user.role === "CONSULTANT";\n}';
    expect(personaReads(source)).toEqual([{ fn: "isFullyOnboarded", line: 2 }]);
  });

  it("finds no persona read outside the allowlist", () => {
    const unexpected = [...offenders].filter(([key]) => !(key in ALLOWLIST));
    expect(Object.fromEntries(unexpected)).toEqual({});
  });

  it("keeps no stale allowlist entry", () => {
    const stale = Object.keys(ALLOWLIST).filter((key) => !offenders.has(key));
    expect(stale).toEqual([]);
  });
});
