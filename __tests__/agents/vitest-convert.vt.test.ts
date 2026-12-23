/** @vitest-environment node */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, expect, it } from "vitest";

import { gitBin } from "../../scripts/ci/git-bin";

const repo = fs.mkdtempSync(path.join(os.tmpdir(), "vitest-convert-"));
execFileSync(gitBin(), ["init", "-q"], { cwd: repo });
afterAll(() => fs.rmSync(repo, { recursive: true, force: true }));

const write = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  fs.writeFileSync(path.join(repo, file), text);
};

it("leaves a jest call Vitest lacks, and lists the lines that still name the old file", () => {
  write(
    "__tests__/lib/env.test.ts",
    'it("x", () => {\n  jest.replaceProperty(process, "env", {});\n});\n',
  );
  write(
    "AGENTS.md",
    "`__tests__/lib/env.test.ts`, lib/env.test.ts, env.test.ts\nrenv.test.ts, db/env.test.ts\n",
  );
  execFileSync(gitBin(), ["add", "-A"], { cwd: repo });

  const out = execFileSync(
    path.resolve("node_modules/.bin/tsx"),
    [
      path.resolve("scripts/dev/vitest/convert.ts"),
      "__tests__/lib/env.test.ts",
    ],
    { cwd: repo, encoding: "utf8" },
  );

  expect(
    fs.readFileSync(path.join(repo, "__tests__/lib/env.vt.test.ts"), "utf8"),
  ).not.toContain("vi.replaceProperty");
  expect(out).toContain("jest.replaceProperty has no Vitest equivalent");
  expect(out.split("\n").filter((l) => l.startsWith("  AGENTS.md:"))).toEqual([
    "  AGENTS.md:1: __tests__/lib/env.test.ts",
    "  AGENTS.md:1: lib/env.test.ts",
    "  AGENTS.md:1: env.test.ts",
  ]);
});

it("writes async after export when a helper has to become async", () => {
  write(
    "__tests__/fixtures/modules.ts",
    'export function prismaModule(): object {\n  return jest.requireActual("./projection");\n}\n',
  );
  write(
    "__tests__/lib/uses.test.ts",
    'import { prismaModule } from "../fixtures/modules";\nit("x", () => {\n  expect(prismaModule()).toBeDefined();\n});\n',
  );
  execFileSync(gitBin(), ["add", "-A"], { cwd: repo });
  execFileSync(
    path.resolve("node_modules/.bin/tsx"),
    [
      path.resolve("scripts/dev/vitest/convert.ts"),
      "__tests__/lib/uses.test.ts",
    ],
    { cwd: repo, encoding: "utf8" },
  );

  expect(
    fs.readFileSync(
      path.join(repo, "__tests__/fixtures/modules.vt.ts"),
      "utf8",
    ),
  ).toContain("export async function prismaModule(): Promise<object>");
});

it("keeps the types a test gave its mocks", () => {
  write(
    "__tests__/lib/typed.test.ts",
    'const f = jest.fn<Promise<null>, [string]>();\nconst db = jest.requireMock<{ a: jest.Mock }>("../../lib/db");\nit("x", () => {\n  expect(f).not.toBe(db);\n});\n',
  );
  execFileSync(
    path.resolve("node_modules/.bin/tsx"),
    [
      path.resolve("scripts/dev/vitest/convert.ts"),
      "__tests__/lib/typed.test.ts",
    ],
    { cwd: repo, encoding: "utf8" },
  );

  const text = fs.readFileSync(
    path.join(repo, "__tests__/lib/typed.vt.test.ts"),
    "utf8",
  );
  expect(text).toContain("vi.fn<(...args: [string]) => Promise<null>>()");
  expect(text).toContain("as unknown as { a: Mock }");
});

it("hoists each variable of one statement on its own, and an object with a cast", () => {
  write(
    "__tests__/lib/hoist.test.ts",
    'const a = jest.fn(),\n  b = {} as { n: number };\njest.mock("../../lib/x", () => ({ a, b }));\nit("x", () => {\n  expect(a).not.toBe(b);\n});\n',
  );
  execFileSync(
    path.resolve("node_modules/.bin/tsx"),
    [
      path.resolve("scripts/dev/vitest/convert.ts"),
      "__tests__/lib/hoist.test.ts",
    ],
    { cwd: repo, encoding: "utf8" },
  );

  const text = fs.readFileSync(
    path.join(repo, "__tests__/lib/hoist.vt.test.ts"),
    "utf8",
  );
  expect(text).toContain("const a = vi.hoisted(() => vi.fn());");
  expect(text).toContain("const b = vi.hoisted(() => ({} as { n: number }));");
});

it("wraps a jest return type, and leaves a name for a promise alone", () => {
  write(
    "__tests__/fixtures/loaders.ts",
    [
      "type Loaded = Promise<{ value: number }>;",
      'export function stub(): jest.Mock {\n  return jest.requireActual("./a").stub;\n}',
      'export function load(): Loaded {\n  return Promise.resolve(jest.requireActual("./a"));\n}',
      "",
    ].join("\n"),
  );
  write(
    "__tests__/lib/loads.test.ts",
    'import { load, stub } from "../fixtures/loaders";\nit("x", () => {\n  expect([load, stub]).toBeDefined();\n});\n',
  );
  execFileSync(gitBin(), ["add", "-A"], { cwd: repo });
  execFileSync(
    path.resolve("node_modules/.bin/tsx"),
    [
      path.resolve("scripts/dev/vitest/convert.ts"),
      "__tests__/lib/loads.test.ts",
    ],
    { cwd: repo },
  );

  const converted = fs.readFileSync(
    path.join(repo, "__tests__/fixtures/loaders.vt.ts"),
    "utf8",
  );
  expect(converted).toContain("export async function stub(): Promise<Mock> {");
  expect(converted).toContain("export async function load(): Loaded {");
});
