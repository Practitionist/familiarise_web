/**
 * @vitest-environment node
 */

/**
 * The join-loading ratchet (AGENTS.md §2.6): a non-transaction request-path
 * Prisma read with three or more relation levels, or any `_count`, passes
 * `relationLoadStrategy: "join"`. This test scans `app/`, `lib/` and
 * `actions/` with the TypeScript AST against the schema's relation map and
 * fails on any such read that neither joins nor is allowlisted below.
 *
 * Scope, deliberately: `find*` operations only; literal `include`/`select`
 * trees only (shared select constants are not expanded, and calls built
 * from variables are invisible — the recording-stub suites pin those);
 * transaction receivers (`tx.*`) are excluded by doctrine. An intentional
 * exclusion carries `// join-loading: allow <reason>` directly above the read
 * (or above the statement that holds it), so the exemption moves with the
 * code. An allow comment that no longer sits on an unjoined read fails as
 * stale, so converting a read means deleting its comment in the same PR.
 */

import { expect, it } from "vitest";
import { readFileSync, readdirSync } from "fs";
import { join, relative, sep } from "path";
import ts from "typescript";

const ROOT = join(__dirname, "../..");

const ALLOW_RE = /\/\/\s*join-loading:\s*allow\b(.*)$/;

const FIND_OPS = new Set([
  "findUnique",
  "findUniqueOrThrow",
  "findFirst",
  "findFirstOrThrow",
  "findMany",
]);

type Relation = { type: string };
const models = new Map<string, Map<string, Relation>>();

function loadSchema(): void {
  const schema = readFileSync(join(ROOT, "prisma/schema.prisma"), "utf8");
  for (const m of schema.matchAll(/model\s+(\w+)\s*\{([\s\S]*?)\n\}/g)) {
    const fields = new Map<string, Relation>();
    for (const raw of m[2].split("\n")) {
      const line = raw.trim();
      if (!line || line.startsWith("//") || line.startsWith("@@")) continue;
      const f = /^(\w+)\s+(\S+)/.exec(line);
      if (f) {
        const type = f[2]
          .replaceAll("[", "")
          .replaceAll("]", "")
          .replaceAll("?", "");
        fields.set(f[1], { type });
      }
    }
    models.set(m[1], fields);
  }
}

const byKey = () =>
  new Map(
    [...models.keys()].map((k) => [k.charAt(0).toLowerCase() + k.slice(1), k]),
  );

function isRelation(model: string, key: string): boolean {
  const f = models.get(model)?.get(key);
  return !!f && models.has(f.type);
}

function countTree(
  model: string,
  obj: ts.ObjectLiteralExpression,
  depth = 0,
): { nodes: number; hasCount: boolean } {
  let nodes = 0;
  let hasCount = false;
  for (const p of obj.properties) {
    if (!ts.isPropertyAssignment(p) && !ts.isShorthandPropertyAssignment(p)) {
      continue;
    }
    const key =
      p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))
        ? p.name.text
        : null;
    if (!key) continue;
    // A shorthand property counts as a relation node but is not expanded.
    const init = ts.isPropertyAssignment(p) ? p.initializer : undefined;
    if (key === "_count") {
      hasCount = true;
      continue;
    }
    if (key === "include" || key === "select") {
      if (init && ts.isObjectLiteralExpression(init)) {
        const sub = countTree(model, init, depth);
        nodes += sub.nodes;
        hasCount ||= sub.hasCount;
      }
      continue;
    }
    if (isRelation(model, key)) {
      nodes += 1;
      const target = models.get(model)!.get(key)!.type;
      if (init && ts.isObjectLiteralExpression(init) && depth < 8) {
        const sub = countTree(target, init, depth + 1);
        nodes += sub.nodes;
        hasCount ||= sub.hasCount;
      }
    }
  }
  return { nodes, hasCount };
}

function* sourceFiles(dir: string): Generator<string> {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    if (e.isDirectory()) {
      if (
        !["node_modules", ".next", ".git", "__tests__", "coverage"].includes(
          e.name,
        )
      ) {
        yield* sourceFiles(full);
      }
    } else if (
      /\.tsx?$/.test(e.name) &&
      !/\.d\.ts$/.test(e.name) &&
      !/\.test\.tsx?$/.test(e.name)
    ) {
      yield full;
    }
  }
}

type Scan = { violations: string[]; stale: string[]; reasonless: string[] };

// The statement that holds `node`: the nearest ancestor whose parent is a
// statement list (a block, a case clause or the file itself).
function enclosingStatement(node: ts.Node): ts.Node {
  let n = node;
  while (
    n.parent &&
    !ts.isBlock(n.parent) &&
    !ts.isSourceFile(n.parent) &&
    !ts.isCaseClause(n.parent) &&
    !ts.isDefaultClause(n.parent) &&
    !ts.isModuleBlock(n.parent)
  ) {
    n = n.parent;
  }
  return n;
}

// The allow comment covering a read: in the run of `//` lines directly above
// the call's line, or above its statement's first line. Returns the 0-based
// line of the comment, or -1.
function allowLineFor(lines: string[], ...startLines: number[]): number {
  for (const start of startLines) {
    for (let i = start - 1; i >= 0 && lines[i].trim().startsWith("//"); i--) {
      if (ALLOW_RE.test(lines[i])) return i;
    }
  }
  return -1;
}

function scan(): Scan {
  const keyMap = byKey();
  const out: Scan = { violations: [], stale: [], reasonless: [] };
  for (const root of ["app", "lib", "actions"]) {
    for (const file of sourceFiles(join(ROOT, root))) {
      const text = readFileSync(file, "utf8");
      if (!/findUnique|findFirst|findMany|join-loading:/.test(text)) continue;
      const rel = relative(ROOT, file).split(sep).join("/");
      const lines = text.split("\n");
      const allowLines = new Set<number>();
      lines.forEach((l, i) => {
        const m = ALLOW_RE.exec(l);
        if (!m) return;
        allowLines.add(i);
        if (!m[1].trim()) out.reasonless.push(`${rel}:${i + 1}`);
      });
      const used = new Set<number>();
      const sf = ts.createSourceFile(
        file,
        text,
        ts.ScriptTarget.Latest,
        true,
        file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
      );
      const lineOf = (n: ts.Node) =>
        sf.getLineAndCharacterOfPosition(n.getStart(sf)).line;
      const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node)) {
          const ex = node.expression;
          if (
            ts.isPropertyAccessExpression(ex) &&
            FIND_OPS.has(ex.name.text) &&
            ts.isPropertyAccessExpression(ex.expression)
          ) {
            const receiver = ex.expression.getText(sf);
            const isTx =
              receiver.startsWith("tx.") || receiver.includes(".tx.");
            const model = keyMap.get(ex.expression.name.text);
            const arg = node.arguments[0];
            if (model && !isTx && arg && ts.isObjectLiteralExpression(arg)) {
              let joined = false;
              for (const p of arg.properties) {
                if (
                  ts.isPropertyAssignment(p) &&
                  p.name.getText(sf) === "relationLoadStrategy" &&
                  ts.isStringLiteralLike(p.initializer) &&
                  p.initializer.text === "join"
                ) {
                  joined = true;
                }
              }
              if (!joined) {
                const { nodes, hasCount } = countTree(model, arg);
                if (nodes >= 3 || hasCount) {
                  const allow = allowLineFor(
                    lines,
                    lineOf(node),
                    lineOf(enclosingStatement(node)),
                  );
                  if (allow >= 0) used.add(allow);
                  else
                    out.violations.push(
                      `${rel}:${lineOf(node) + 1} ${model}.${ex.name.text}`,
                    );
                }
              }
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
      for (const i of allowLines) {
        if (!used.has(i)) out.stale.push(`${rel}:${i + 1}`);
      }
    }
  }
  return out;
}

loadSchema();

it("every non-transaction read with 3+ relation levels or _count joins or carries a reasoned allow comment", () => {
  expect(scan()).toEqual({ violations: [], stale: [], reasonless: [] });
}, 180_000);
