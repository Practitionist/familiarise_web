// @vitest-environment node
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { createProcessor } from "@mdx-js/mdx";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  GENERATED_FILE,
  loadHelpArticles,
  renderHelpModule,
} from "@/lib/help/generate";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "help-"));
  mkdirSync(path.join(dir, "getting-started"));
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

const HEADER: Record<string, string | undefined> = {
  title: "A title",
  excerpt: "An excerpt",
  updated: "September 2026",
  contactCategory: "general",
  related: "[]",
  order: "1",
};

function write(
  name: string,
  body: string,
  header: Partial<typeof HEADER> = {},
) {
  const lines = Object.entries({ ...HEADER, ...header })
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key}: ${value}`);
  writeFileSync(
    path.join(dir, "getting-started", name),
    `---\n${lines.join("\n")}\n---\n\n${body}\n`,
  );
}

const load = () => loadHelpArticles(dir, createProcessor);

describe("help articles", () => {
  it("has a generated file that matches the Markdown", async () => {
    expect(readFileSync(GENERATED_FILE, "utf8")).toBe(
      await renderHelpModule(process.cwd(), createProcessor),
    );
  });

  it("reads sections, paragraphs and a list, in `order`", () => {
    write("b.md", "## H\n\nOne\ntwo.\n\n- x\n- y", { order: "1" });
    write("a.md", "## H\n\nText.", { order: "2" });
    const [first, second] = load();
    expect([first.slug, second.slug]).toEqual(["b", "a"]);
    expect(first.sections).toEqual([
      { heading: "H", paragraphs: ["One two."], list: ["x", "y"] },
    ]);
  });

  it.each([
    ["HTML", "## H\n\n<div>x</div>"],
    ["inline HTML", "## H\n\nA <b>b</b>."],
    ["an image", "## H\n\n![a](/a.png)"],
    ["a link", "## H\n\n[a](/a)"],
    ["emphasis", "## H\n\nA *b*."],
    ["a numbered list", "## H\n\n1. x"],
    ["a nested list", "## H\n\n- x\n  - y"],
    ["a paragraph after a list", "## H\n\n- x\n\nAfter."],
    ["a table", "## H\n\n| a |\n| - |\n| 1 |"],
    ["a third-level heading", "## H\n\n### I\n\nx"],
    ["text before the first heading", "x\n\n## H\n\ny"],
    ["an empty section", "## H"],
  ])("rejects %s, naming the file", (_, body) => {
    write("a.md", body);
    expect(load).toThrow(/getting-started\/a\.md: /);
  });

  it.each([
    ["a missing title", { title: undefined }, /title/],
    ["an unknown field", { slug: "x" }, /slug/],
    ["a bad date", { updated: "2026-09-01" }, /updated/],
    [
      "an unknown contact category",
      { contactCategory: "x" },
      /contactCategory/,
    ],
    ["a missing order", { order: undefined }, /order/],
  ])("rejects %s", (_, header, message) => {
    write("a.md", "## H\n\nx", header);
    expect(load).toThrow(message);
  });

  it("keeps a bare email or web address as plain text", () => {
    const text =
      "Write to help@example.com, www.example.com or https://example.com/a.";
    write("a.md", `## H\n\n${text}\n\n- help@example.com`);
    expect(load()[0].sections[0]).toEqual({
      heading: "H",
      paragraphs: [text],
      list: ["help@example.com"],
    });
  });

  it.each([
    "[step](step)",
    "[www.example.com](http://www.example.com)",
    "<https://example.com>",
  ])("rejects the written link %s", (link) => {
    write("a.md", `## H\n\nSee ${link} now.`);
    expect(load).toThrow(/a\.md: "link" is not supported/);
  });

  it.each([
    ["a cut value", { title: "Fix issue #1" }, /a\.md: title: .*quotes/],
    ["a value cut entirely", { excerpt: "#1 rule" }, /a\.md: excerpt: /],
  ])("rejects %s", (_, header, message) => {
    write("a.md", "## H\n\nx", header);
    expect(load).toThrow(message);
  });

  it("allows a quoted `#` and a comment on its own line", () => {
    write("a.md", "## H\n\nx", {
      title: '"Fix issue #1"',
      excerpt: "C# basics\n# a comment",
    });
    expect(load()[0]).toMatchObject({
      title: "Fix issue #1",
      excerpt: "C# basics",
    });
  });

  it("rejects a shared order", () => {
    write("a.md", "## H\n\nx");
    write("b.md", "## H\n\nx");
    expect(load).toThrow(/share an "order"/);
  });

  it("rejects an unknown category folder", () => {
    mkdirSync(path.join(dir, "billing"));
    expect(load).toThrow(/content\/help\/billing: unknown category/);
  });

  it("rejects a related article that does not exist", async () => {
    const help = path.join(dir, "content", "help");
    mkdirSync(help, { recursive: true });
    write("a.md", "## H\n\nx", { related: "[booking/none]" });
    renameSync(
      path.join(dir, "getting-started"),
      path.join(help, "getting-started"),
    );
    await expect(renderHelpModule(dir, createProcessor)).rejects.toThrow(
      /related "booking\/none" does not exist/,
    );
  });
});
