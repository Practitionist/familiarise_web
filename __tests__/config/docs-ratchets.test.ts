/** @vitest-environment node */
import { afterEach, beforeEach, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { BASELINE, checkDrift } from "@/scripts/ci/check-docs-drift";
import { countWords, splitPage } from "@/scripts/ci/docs-markdown";
import { throwawayRepo } from "../fixtures/ci-workflow";

let repo: ReturnType<typeof throwawayRepo>;

beforeEach(() => {
  repo = throwawayRepo();
});

afterEach(() => rmSync(repo.dir, { recursive: true, force: true }));

function write(file: string, text: string): void {
  mkdirSync(path.join(repo.dir, path.dirname(file)), { recursive: true });
  writeFileSync(path.join(repo.dir, file), text);
}

const words = (n: number) => "word ".repeat(n);
const baseline = () =>
  JSON.parse(readFileSync(path.join(repo.dir, BASELINE), "utf8"));
const record = () => checkDrift(repo.dir, { update: true, allowNew: true });
const check = () => {
  const { failed, lines } = checkDrift(repo.dir);
  return { failed, output: lines.join("\n") };
};

it("fails on a link or path that is new, or one more of a known one", () => {
  write("lib/here.ts", "");
  write("docs/a.md", "[x](gone.md) `lib/here` [here](../lib/here.ts)\n");
  record();
  expect(baseline().findings).toEqual({
    "docs/a.md | broken-link | gone.md": 1,
  });
  write("docs/a.md", "\n\n[x](gone.md) `lib/here`\n");
  expect(check().failed).toBe(false);

  write("docs/a.md", "[x](gone.md)\n[y](gone.md) `lib/gone.ts`\n");
  const { failed, output } = check();
  expect(failed).toBe(true);
  expect(output).toContain("gone.md (2 here, 1 in the baseline)");
  expect(output).toContain("cited path does not exist: lib/gone.ts");
});

it("does not count a path the repository ignores", () => {
  write(".gitignore", "lib/local.ts\n");
  write("lib/here.ts", "");
  write("lib/local.ts", "");
  write("docs/a.md", "`lib/local.ts`\n");
  expect(check().output).toContain("cited path does not exist: lib/local.ts");
});

it("fails on a stale entry until the baseline is rewritten, which only shrinks", () => {
  write("docs/a.md", "[x](gone.md)\n");
  record();
  write("docs/a.md", "[y](other.md)\n");
  expect(check().output).toContain("--update-baseline");

  const refused = checkDrift(repo.dir, { update: true });
  expect(refused.failed).toBe(true);
  expect(refused.lines.join("\n")).toContain("--allow-new");
  expect(baseline().findings).toEqual({});

  record();
  expect(check().failed).toBe(false);
});

it("never records a line number in start-here", () => {
  write("docs/start-here/a.md", "See lib/x.ts:12.\n");
  expect(record().failed).toBe(true);
  expect(baseline().findings).toEqual({});
  expect(check().failed).toBe(true);
});

it("fails on a page over the limit that the baseline does not list", () => {
  write("docs/a.md", words(3000));
  expect(check().failed).toBe(false);
  write(".claude/skills/x/SKILL.md", words(3001));
  expect(check().output).toContain("3001 words; the limit is 3000");
  expect(checkDrift(repo.dir, { update: true }).failed).toBe(true);
  expect(baseline().pages).toEqual({});
});

it("holds a listed page to its recorded length", () => {
  write("docs/a.md", words(4000));
  record();
  expect(baseline().pages).toEqual({ "docs/a.md": 4000 });

  write("docs/a.md", words(4001));
  expect(check().output).toContain("the baseline records 4000");

  write("docs/a.md", words(3500));
  expect(check()).toMatchObject({ failed: false });
  expect(check().output).toContain("down from 4000");
  checkDrift(repo.dir, { update: true });
  expect(baseline().pages).toEqual({ "docs/a.md": 3500 });

  write("docs/a.md", words(100));
  expect(check().failed).toBe(true);
  unlinkSync(path.join(repo.dir, "docs/a.md"));
  expect(check().failed).toBe(true);
  expect(checkDrift(repo.dir, { update: true }).failed).toBe(false);
  expect(baseline().pages).toEqual({});
});

it("lets an excepted page be any length, while it needs to", () => {
  write(
    BASELINE,
    JSON.stringify({
      exceptions: { "docs/a.md": "generated" },
      findings: {},
      pages: {},
    }),
  );
  write("docs/a.md", words(9000));
  expect(check().failed).toBe(false);
  write("docs/a.md", words(10));
  expect(check().output).toContain("no longer needs its exception");
});

it("finds fenced blocks and counts only the words outside them", () => {
  const page = splitPage(
    [
      "# One two",
      "| three | - |",
      "|:------|--:|",
      "````md",
      "```mermaid",
      "```",
      "````",
      "- item",
      "  ```mermaid",
      "  flowchart TD",
      "  ```",
    ].join("\n"),
  );
  expect(countWords(page)).toBe(4);
  expect(page.blocks.map((b) => [b.lang, b.line])).toEqual([
    ["md", 4],
    ["mermaid", 9],
  ]);
});

// The real parser needs a network install; this stands in for it from the same folder.
function fakeParser(): string {
  const dir = path.join(repo.dir, ".git", "parser");
  write(
    ".git/parser/node_modules/mermaid/dist/mermaid.core.mjs",
    `export default { parse: async (code) => {
      if (code.includes("BROKEN")) throw new Error("Parse error on line 1");
    } };`,
  );
  return dir;
}

function diagrams(...args: string[]) {
  const root = path.join(__dirname, "../..");
  return spawnSync(
    path.join(root, "node_modules/.bin/tsx"),
    [path.join(root, "scripts/ci/check-docs-diagrams.ts"), ...args],
    { cwd: repo.dir, encoding: "utf8" },
  );
}

it("fails on a broken diagram in a changed page only", () => {
  write("docs/old.md", "```mermaid\nBROKEN\n```\n");
  const base = repo.commit();
  expect(diagrams(base, "--count").stdout.trim()).toBe("0");

  write("docs/new.md", "text\n\n```mermaid\nBROKEN\n```\n");
  expect(diagrams(base, "--count").stdout.trim()).toBe("1");

  const unparsed = diagrams(base);
  expect(unparsed.status).toBe(0);
  expect(unparsed.stdout).toContain("npm install --prefix");

  const parsed = diagrams(base, fakeParser());
  expect(parsed.status).toBe(1);
  expect(parsed.stdout).toMatch(/docs\/new\.md(:|,line=)3\b/);
  expect(parsed.stdout).toContain("Parse error on line 1");
  expect(parsed.stdout).not.toContain("docs/old.md");
});
