// Converts Jest test files to Vitest: `x.test.ts` is written as `x.vt.test.ts` and removed.
// A helper that uses `jest` gets a `.vt` copy and stays until its last Jest user has moved.
// Lists the lines that still name a converted test by its old file name.
// Usage: node_modules/.bin/tsx scripts/dev/vitest/convert.ts <test file>...
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";

import ts from "typescript";

import { gitBin } from "../../ci/git-bin";

type Edit = { start: number; end: number; text: string };
type Report = { rules: Record<string, number>; warnings: string[] };

const VITEST_GLOBALS = [
  "describe",
  "it",
  "test",
  "expect",
  "beforeEach",
  "beforeAll",
  "afterEach",
  "afterAll",
];
// `jest` methods with no `vi` method of that name; they are left for the author.
const NO_VITEST = new Set([
  "createMockFromModule",
  "replaceProperty",
  "retryTimes",
]);
const TYPE_NAMES: Record<string, string> = {
  Mock: "Mock",
  Mocked: "Mocked",
  MockedFunction: "MockedFunction",
  MockedClass: "MockedClass",
  SpyInstance: "MockInstance",
  Spied: "MockInstance",
};

/** Where `async` goes in front of a function: after its other modifiers, such as `export`. */
const asyncAt = (fn: ts.Node, source: ts.SourceFile) => {
  const last = ts.canHaveModifiers(fn) && ts.getModifiers(fn)?.at(-1);
  return last ? last.end + 1 : fn.getStart(source);
};

/** `Promise<...>`, or a name this file gives to one. */
function isPromise(type: ts.TypeNode, source: ts.SourceFile): boolean {
  if (!ts.isTypeReferenceNode(type)) return false;
  const name = type.typeName.getText(source);
  if (name === "Promise") return true;
  const alias = source.statements.find(
    (s): s is ts.TypeAliasDeclaration =>
      ts.isTypeAliasDeclaration(s) && s.name.text === name,
  );
  return !!alias && isPromise(alias.type, source);
}

/** What makes a function async: the keyword, and `Promise` around a declared return type. */
function asyncEdits(fn: ts.Node, source: ts.SourceFile) {
  const at = asyncAt(fn, source);
  const edits: Edit[] = [{ start: at, end: at, text: "async " }];
  const result = ts.isFunctionLike(fn) ? fn.type : undefined;
  if (!result || isPromise(result, source)) return edits;
  // Two insertions, so a `jest.` type inside is still renamed by its own edit.
  const start = result.getStart(source);
  edits.push({ start, end: start, text: "Promise<" });
  edits.push({ start: result.end, end: result.end, text: ">" });
  return edits;
}

const parse = (file: string, text: string) =>
  ts.createSourceFile(
    file,
    text,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );

function walk(node: ts.Node, visit: (n: ts.Node) => void) {
  visit(node);
  node.forEachChild((child) => walk(child, visit));
}

function apply(text: string, edits: Edit[]) {
  return [...edits]
    .sort((a, b) => b.start - a.start || b.end - a.end)
    .reduce(
      (out, e) => out.slice(0, e.start) + e.text + out.slice(e.end),
      text,
    );
}

const jestMethod = (node: ts.Node): string | null =>
  ts.isCallExpression(node) &&
  ts.isPropertyAccessExpression(node.expression) &&
  ts.isIdentifier(node.expression.expression) &&
  node.expression.expression.text === "jest"
    ? node.expression.name.text
    : null;

const isTopLevelStatement = (node: ts.Node) =>
  ts.isExpressionStatement(node.parent) && ts.isSourceFile(node.parent.parent);

/** `requireActual`, `requireMock` and `require` become awaited imports. */
function requires(file: string, input: string, report: Report) {
  let text = input;
  // One call per pass, innermost last, so nested edits never overlap.
  for (let guard = 0; guard < 500; guard++) {
    const source = parse(file, text);
    let target: { call: ts.CallExpression; kind: string } | undefined;
    walk(source, (node) => {
      if (target || !ts.isCallExpression(node)) return;
      const method = jestMethod(node);
      if (method === "requireActual" || method === "requireMock") {
        target = { call: node, kind: method };
      } else if (
        ts.isIdentifier(node.expression) &&
        node.expression.text === "require"
      ) {
        target = { call: node, kind: "require" };
      }
    });
    if (!target) return text;
    const { call, kind } = target;
    const spec = call.arguments[0].getText(source);
    const typed = call.typeArguments?.[0]?.getText(source);
    const generic = typed
      ? `<${typed}>`
      : ts.isStringLiteral(call.arguments[0])
        ? `<typeof import(${spec})>`
        : "";
    // jest.requireActual is renamed inside the replacement, so the next pass skips it.
    let replacement = `(await import(${spec}))`;
    if (kind === "requireActual")
      replacement = `(await vi.importActual${generic}(${spec}))`;
    else if (typed) replacement = `(${replacement} as unknown as ${typed})`;
    else if (ts.isAsExpression(call.parent))
      replacement = `(${replacement} as unknown)`;
    const edits: Edit[] = [
      { start: call.getStart(source), end: call.end, text: replacement },
    ];
    let fn: ts.Node | undefined = call.parent;
    while (fn && !ts.isFunctionLike(fn)) fn = fn.parent;
    if (fn && ts.isFunctionLike(fn)) {
      const isAsync = ts
        .getModifiers(fn as ts.HasModifiers)
        ?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword);
      if (!isAsync) {
        const callback =
          ts.isCallExpression(fn.parent) &&
          (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn));
        if (!callback) {
          report.warnings.push(`await in a helper function: ${spec}`);
        }
        edits.push(...asyncEdits(fn, source));
        report.rules["made-async"] = (report.rules["made-async"] ?? 0) + 1;
      }
    }
    report.rules[kind] = (report.rules[kind] ?? 0) + 1;
    text = apply(text, edits);
  }
  throw new Error(`${file}: requires did not converge`);
}

/** Renames the `jest` object, its types, its options and the environment docblock. */
function rename(file: string, input: string, report: Report) {
  const source = parse(file, input);
  const edits: Edit[] = [];
  const types = new Set<string>();
  const count = (rule: string) =>
    (report.rules[rule] = (report.rules[rule] ?? 0) + 1);
  const replace = (node: ts.Node, text: string) =>
    edits.push({ start: node.getStart(source), end: node.end, text });

  walk(source, (node) => {
    const method = jestMethod(node);
    if (method && ts.isCallExpression(node)) {
      const callee = node.expression as ts.PropertyAccessExpression;
      // `jest.mocked` types deeply unless told not to; `vi.mocked` types shallowly unless told to.
      if (method === "mocked") {
        const [value, options] = node.arguments;
        const shallow = /shallow:\s*true/.test(options?.getText(source) ?? "");
        if (!shallow) {
          const from = options ? options.getStart(source) : value.end;
          const to = options ? options.end : value.end;
          edits.push({
            start: from,
            end: to,
            text: `${options ? "" : ", "}{ deep: true }`,
          });
        }
        replace(callee, "vi.mocked");
        count("jest.mocked");
        return;
      }
      if (method === "mock" && !isTopLevelStatement(node)) {
        replace(callee, "vi.doMock");
        count("nested-mock-to-doMock");
        return;
      }
      if (method === "isolateModules" || method === "isolateModulesAsync") {
        const [callback] = node.arguments;
        replace(
          node,
          `vi.resetModules(); await (${callback.getText(source)})()`,
        );
        count("isolateModules");
        let fn: ts.Node | undefined = node.parent;
        while (fn && !ts.isFunctionLike(fn)) fn = fn.parent;
        if (
          fn &&
          !ts
            .getModifiers(fn as ts.HasModifiers)
            ?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)
        ) {
          const at = asyncAt(fn, source);
          if (!edits.some((e) => e.start === at))
            edits.push(...asyncEdits(fn, source));
          if (!(
            ts.isCallExpression(fn.parent) && !ts.isFunctionDeclaration(fn)
          )) {
            report.warnings.push(
              "isolateModules inside a helper: callers need await",
            );
          }
        }
        report.warnings.push("isolateModules rewritten as resetModules");
        return;
      }
      if (method === "setTimeout") {
        replace(
          node,
          `vi.setConfig({ testTimeout: ${node.arguments[0].getText(source)} })`,
        );
        count("setTimeout");
        return;
      }
    }
    // Vitest runs `new mock()` with the implementation itself, and an arrow cannot be constructed.
    if (
      ts.isArrowFunction(node) &&
      ts.isCallExpression(node.parent) &&
      /(^(vi|jest)\.fn|\.mockImplementation(Once)?)$/.test(
        node.parent.expression.getText(source),
      ) &&
      ts.isParenthesizedExpression(node.body) &&
      ts.isObjectLiteralExpression(node.body.expression)
    ) {
      const params = node.parameters.map((p) => p.getText(source)).join(", ");
      edits.push({
        start: node.getStart(source),
        end: node.body.expression.getStart(source),
        text: `${ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword) ? "async " : ""}function (${params}) { return `,
      });
      edits.push({
        start: node.body.expression.end,
        end: node.end,
        text: "; }",
      });
      count("constructible-mock");
    }
    if (
      ts.isPropertyAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "jest"
    ) {
      if (NO_VITEST.has(node.name.text)) {
        report.warnings.push(
          `jest.${node.name.text} has no Vitest equivalent, rewrite it by hand`,
        );
        return;
      }
      const replaced = edits.some(
        (e) => e.start <= node.getStart(source) && e.end >= node.end,
      );
      if (!replaced) {
        replace(node.expression, "vi");
        count(`jest.${node.name.text}`);
      }
      return;
    }
    // Jest took the result and the arguments, `<R, A>`; Vitest takes the function's type.
    if (
      (ts.isCallExpression(node) &&
        node.expression.getText(source) === "jest.fn") ||
      (ts.isTypeReferenceNode(node) &&
        node.typeName.getText(source) === "jest.Mock")
    ) {
      const [result, args] = node.typeArguments ?? [];
      if (result && args) {
        edits.push({
          start: result.getStart(source),
          end: args.end,
          text: `(...args: ${args.getText(source)}) => ${result.getText(source)}`,
        });
        count("function-type");
      }
    }
    if (
      ts.isTypeReferenceNode(node) &&
      ts.isQualifiedName(node.typeName) &&
      node.typeName.left.getText(source) === "jest"
    ) {
      const name = TYPE_NAMES[node.typeName.right.text];
      if (!name) {
        report.warnings.push(`unknown jest type ${node.typeName.right.text}`);
        return;
      }
      types.add(name);
      replace(node.typeName, name);
      count("jest-types");
    }
    if (
      ts.isPropertyAssignment(node) &&
      node.name.getText(source) === "advanceTimers"
    ) {
      replace(node.name, "shouldAdvanceTime");
      count("advanceTimers-option");
    }
    if (
      ts.isPropertyAssignment(node) &&
      node.name.getText(source) === "doNotFake"
    ) {
      replace(node.name, "toNotFake");
      count("doNotFake-option");
    }
  });

  let text = apply(input, edits);
  if (/@jest-environment/.test(text)) {
    text = text.replace(/@jest-environment/g, "@vitest-environment");
    count("environment-docblock");
  }
  return { text, types };
}

/** Wraps the top-level variables a mock factory reads in `vi.hoisted`. */
function hoist(file: string, input: string, report: Report) {
  const source = parse(file, input);
  const declared = new Map<string, ts.VariableStatement>();
  const imported = new Map<string, string>();
  for (const statement of source.statements) {
    if (ts.isVariableStatement(statement)) {
      for (const d of statement.declarationList.declarations) {
        walk(d.name, (n) => {
          if (ts.isIdentifier(n)) declared.set(n.text, statement);
        });
      }
    }
    if (ts.isClassDeclaration(statement) && statement.name) {
      declared.set(statement.name.text, statement as never);
    }
    if (ts.isImportDeclaration(statement) && statement.importClause) {
      const spec = statement.moduleSpecifier.getText(source);
      const { name, namedBindings } = statement.importClause;
      const bind = (local: string, pattern: string) =>
        imported.set(local, `const ${pattern} = await import(${spec});`);
      if (name) bind(name.text, `{ default: ${name.text} }`);
      if (namedBindings && ts.isNamespaceImport(namedBindings)) {
        bind(namedBindings.name.text, namedBindings.name.text);
      } else if (namedBindings) {
        for (const e of namedBindings.elements) {
          const from = e.propertyName ? `${e.propertyName.text}: ` : "";
          bind(e.name.text, `{ ${from}${e.name.text} }`);
        }
      }
    }
  }
  const needed = new Set<ts.VariableStatement>();
  const scan = (node: ts.Node) =>
    walk(node, (n) => {
      if (!ts.isIdentifier(n)) return;
      if (ts.isPropertyAccessExpression(n.parent) && n.parent.name === n)
        return;
      if (ts.isPropertyAssignment(n.parent) && n.parent.name === n) return;
      const statement = declared.get(n.text);
      if (statement && !needed.has(statement)) {
        needed.add(statement);
        scan(statement);
      }
    });
  walk(source, (node) => {
    if (
      ts.isCallExpression(node) &&
      node.expression.getText(source) === "vi.mock" &&
      node.arguments[1]
    ) {
      scan(node.arguments[1]);
    }
  });

  const edits: Edit[] = [];
  for (const statement of needed) {
    // Vitest refuses `export const x = vi.hoisted(...)`, so the export moves below.
    const modifier = ts.isVariableStatement(statement)
      ? statement.modifiers?.find((m) => m.kind === ts.SyntaxKind.ExportKeyword)
      : undefined;
    if (modifier && ts.isVariableStatement(statement)) {
      const names = statement.declarationList.declarations.map((d) =>
        d.name.getText(source),
      );
      edits.push({
        start: modifier.getStart(source),
        end: modifier.end + 1,
        text: "",
      });
      edits.push({
        start: statement.end,
        end: statement.end,
        text: `\nexport { ${names.join(", ")} };`,
      });
    }
    if (!ts.isVariableStatement(statement)) {
      report.warnings.push("a mock factory reads a top-level class");
      continue;
    }
    // Vitest refuses a second `vi.hoisted` in one statement, so each variable gets its own.
    const { declarations } = statement.declarationList;
    const keyword = statement.declarationList.getText(source).split(/\s/)[0];
    declarations.slice(1).forEach((d, i) =>
      edits.push({
        start: declarations[i].end,
        end: d.getStart(source),
        text: `;\n${keyword} `,
      }),
    );
    for (const d of declarations) {
      if (!d.initializer) {
        report.warnings.push(
          `factory reads uninitialised ${d.name.getText(source)}`,
        );
        continue;
      }
      const loads = new Set<string>();
      walk(d.initializer, (n) => {
        const load = ts.isIdentifier(n) ? imported.get(n.text) : undefined;
        if (load && !ts.isPropertyAccessExpression(n.parent)) loads.add(load);
        if (
          load &&
          ts.isPropertyAccessExpression(n.parent) &&
          n.parent.expression === n
        ) {
          loads.add(load);
        }
      });
      const body = d.initializer.getText(source);
      const wrapped = body.startsWith("{") ? `(${body})` : body;
      const awaits = /\bawait\b/.test(body) || loads.size > 0;
      const hoisted = loads.size
        ? `{ ${[...loads].join(" ")} return ${body}; }`
        : wrapped;
      if (loads.size) {
        report.rules["hoisted-with-import"] =
          (report.rules["hoisted-with-import"] ?? 0) + 1;
      }
      edits.push({
        start: d.initializer.getStart(source),
        end: d.initializer.end,
        text: awaits
          ? `await vi.hoisted(async () => ${hoisted})`
          : `vi.hoisted(() => ${hoisted})`,
      });
      report.rules["hoisted"] = (report.rules["hoisted"] ?? 0) + 1;
    }
  }
  return apply(input, edits);
}

function imports(file: string, input: string, types: Set<string>) {
  const source = parse(file, input);
  const used = new Set<string>();
  walk(source, (n) => {
    if (
      ts.isIdentifier(n) &&
      (n.text === "vi" || VITEST_GLOBALS.includes(n.text)) &&
      !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) &&
      !(ts.isPropertyAssignment(n.parent) && n.parent.name === n)
    ) {
      used.add(n.text);
    }
  });
  const names = [...used]
    .sort((a, b) => a.localeCompare(b))
    .concat(
      [...types].sort((a, b) => a.localeCompare(b)).map((t) => `type ${t}`),
    );
  if (names.length === 0) return input;
  const line = `import { ${names.join(", ")} } from "vitest";\n`;
  // After the docblock, so the environment comment stays first in the file.
  const first = source.statements[0];
  const at = first ? first.getStart(source) : input.length;
  return input.slice(0, at) + line + input.slice(at);
}

const reports: Record<string, Report> = {};
const twins = new Map<string, string>();
const twinName = (file: string) =>
  /\.test\.tsx?$/.test(file)
    ? file.replace(/\.test\.(tsx?)$/, ".vt.test.$1")
    : file.replace(/\.(tsx?)$/, ".vt.$1");

/** A local module that uses `jest`, directly or through an import, so it needs a twin too. */
function helper(from: string, spec: string): string | null {
  if (!/^(\.|@\/__tests__\/)/.test(spec)) return null;
  const base = spec.startsWith("@/")
    ? resolve(spec.slice(2))
    : resolve(dirname(from), spec);
  const file = [".ts", ".tsx", "/index.ts"]
    .map((x) => base + x)
    .find((x) => existsSync(x));
  if (!file || !relative(".", file).startsWith("__tests__/")) return null;
  if (/\.test\.tsx?$/.test(file)) return null;
  return relative(".", file);
}

function convert(file: string): boolean {
  if (twins.has(file)) return twins.get(file) !== file;
  twins.set(file, file);
  const isTest = /\.test\.tsx?$/.test(file);
  // A helper copy from an earlier batch carries hand edits, so it is used and never rewritten.
  if (!isTest && existsSync(twinName(file))) {
    twins.set(file, twinName(file));
    return true;
  }
  let input = readFileSync(file, "utf8");
  const source = parse(file, input);
  const edits: Edit[] = [];
  walk(source, (node) => {
    if (!ts.isStringLiteral(node)) return;
    const target = helper(file, node.text);
    if (target && convert(target)) {
      edits.push({
        start: node.getStart(source),
        end: node.end,
        text: JSON.stringify(`${node.text}.vt`),
      });
    }
  });
  input = apply(input, edits);
  if (!isTest && edits.length === 0 && !/\bjest[.\n]/.test(input)) return false;
  const report: Report = { rules: {}, warnings: [] };
  const awaited = requires(file, input, report);
  const { text, types } = rename(file, awaited, report);
  const output = imports(file, hoist(file, text, report), types);
  // Vitest prints `%p` literally in a title; `%j` is the closest it has.
  // `wx`: a test already converted carries hand edits, so it is never written over.
  writeFileSync(twinName(file), output.replace(/%p\b/g, "%j"), {
    flag: isTest ? "wx" : "w",
  });
  if (isTest) rmSync(file);
  twins.set(file, twinName(file));
  reports[file] = report;
  return true;
}

/** `path:line: name` for every line that names one of `tests` by its old file name. */
function staleReferences(tests: string[]): string[] {
  const names = new Set<string>();
  for (const test of tests) {
    const parts = test.split("/");
    parts.forEach((_, i) => names.add(parts.slice(i).join("/")));
  }
  // A constant pattern, so that no argument of this script reaches git.
  const grep = spawnSync(
    gitBin(),
    ["grep", "--untracked", "-nIE", String.raw`\.test\.tsx?`],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  return grep.stdout.split("\n").flatMap((match) => {
    const [file, line, ...text] = match.split(":");
    return text
      .join(":")
      .split(/[^\w./[\]-]+/)
      .map((token) => token.replace(/^(\.{1,2}\/)+/, "").replace(/\.+$/, ""))
      .filter((token) => names.has(token))
      .map((token) => `  ${file}:${line}: ${token}`);
  });
}

const files = process.argv.slice(2);
if (files.length === 0) {
  console.error("usage: convert.ts <test file>...");
  process.exit(2);
}
for (const file of files) {
  if (!existsSync(file) && existsSync(twinName(file)))
    console.log(`already converted: ${file}`);
  else if (/\.test\.tsx?$/.test(file) && !file.includes(".vt.")) convert(file);
  else console.warn(`skipped, not a Jest test file: ${file}`);
}
const warned = Object.entries(reports).filter(([, r]) => r.warnings.length > 0);
for (const [file, r] of warned) {
  console.log(`check by hand: ${file}: ${r.warnings.join("; ")}`);
}
const stale = staleReferences(
  Object.keys(reports).filter((file) => /\.test\.tsx?$/.test(file)),
);
if (stale.length > 0) {
  console.log(
    `still named by the old file name (a jest command there must become a vitest one):\n${stale.join("\n")}`,
  );
}
console.log(
  `converted ${Object.keys(reports).length} files, ${warned.length} to check by hand`,
);
