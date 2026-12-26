// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/components/marketing/font", () => ({ hanken: { variable: "" } }));

import { generateStaticParams } from "@/app/blog/[slug]/page";
import { ArticleBody } from "@/components/blog/ArticleBody";
import {
  loadArticles,
  MAX_IMAGE_BYTES,
  publishedArticles,
  visibleArticles,
  type Article,
  type BlogDirs,
} from "@/lib/blog/loader";
import {
  articleJsonLd,
  articleMetadata,
  blogRobots,
  blogSitemap,
  NO_INDEX,
} from "@/lib/blog/seo";
import { diagramHash } from "@/lib/blog/source";

let root: string;
let dirs: BlogDirs;

beforeEach(() => {
  vi.stubEnv("CONTEXT", "production");
  root = mkdtempSync(path.join(tmpdir(), "blog-"));
  dirs = {
    content: path.join(root, "content"),
    publicDir: path.join(root, "public"),
  };
  mkdirSync(dirs.content);
  mkdirSync(path.join(dirs.publicDir, "blog"), { recursive: true });
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const HEADER = {
  title: "A title",
  description: "A description",
  date: "2026-02-28",
  author: "familiarise-team",
  category: "technology",
  subcategory: "system-design",
  tags: "[one]",
  draft: "false",
};

function write(
  file: string,
  body: string,
  header: Partial<Record<string, string>> = {},
) {
  const lines = Object.entries({ ...HEADER, ...header })
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key}: ${value}`);
  writeFileSync(
    path.join(dirs.content, file),
    `---\n${lines.join("\n")}\n---\n\n${body}\n`,
  );
}

const asset = (name: string, content: string | Buffer = "<svg/>") =>
  writeFileSync(path.join(dirs.publicDir, "blog", name), content);

const load = () => loadArticles(dirs);
const html = async (article: Article) =>
  renderToStaticMarkup(await ArticleBody({ article }));

const DIAGRAM = "flowchart LR\n  accTitle: Two boxes\n  A --> B";
const fence = (source: string) => `\`\`\`mermaid\n${source}\n\`\`\``;

describe("header", () => {
  it.each([
    ["a missing title", { title: undefined }, /a\.md: title/],
    ["an unknown field", { slug: "x" }, /a\.md: .*slug/],
    ["a date that does not exist", { date: "2026-02-30" }, /a\.md: date/],
    ["an unknown author", { author: "nobody" }, /a\.md: author/],
    ["updated before date", { updated: "2026-02-01" }, /a\.md: updated/],
    ["a missing draft flag", { draft: undefined }, /a\.md: draft/],
    ["an unknown category", { category: "cooking" }, /a\.md: category/],
    [
      "a subcategory of another category",
      { category: "finance" },
      /a\.md: subcategory: is not in this category/,
    ],
  ])("rejects %s, naming the file and field", (_, header, message) => {
    write("a.md", "Text.", header);
    expect(load).toThrow(message);
  });

  it("rejects one slug in both formats, and a name that is not kebab-case", () => {
    write("a.md", "Text.");
    write("a.mdx", "Text.");
    expect(load).toThrow(/both \.md and \.mdx/);
    rmSync(path.join(dirs.content, "a.mdx"));
    write("Bad_Name.md", "Text.");
    expect(load).toThrow(/kebab-case/);
  });
});

describe("images and diagrams", () => {
  it.each([
    ["a missing image", "![alt](/blog/none.svg)", /does not exist/],
    ["a missing alt text", "![](/blog/here.svg)", /no alt text/],
    ["an image elsewhere", "![alt](https://example.com/a.png)", /under \/blog/],
    ["a reference image", "![alt][r]\n\n[r]: /blog/none.svg", /does not exist/],
  ])("rejects %s", (_, body, message) => {
    asset("here.svg");
    write("a.md", body);
    expect(load).toThrow(message);
  });

  it("checks the cover, and the 4 MB limit", () => {
    write("a.md", "Text.", { cover: "{ src: /blog/c.jpg, alt: Cover }" });
    expect(load).toThrow(/c\.jpg" does not exist/);
    asset("c.jpg", Buffer.alloc(MAX_IMAGE_BYTES + 1));
    expect(load).toThrow(/larger than 4 MB/);
  });

  it("wants the Excalidraw source beside its export", () => {
    asset("x.excalidraw.svg");
    write("a.md", "![alt](/blog/x.excalidraw.svg)");
    expect(load).toThrow(/no \.excalidraw source/);
    asset("x.excalidraw", "{}");
    expect(load).not.toThrow();
  });

  it("fails a diagram with no accTitle or no current picture", () => {
    write("a.md", fence("flowchart LR\n  A --> B"));
    expect(load).toThrow(/no "accTitle:"/);
    write("a.md", fence(DIAGRAM));
    expect(load).toThrow(/npm run blog:diagrams/);
  });

  it("shows the committed picture, and goes stale when the source changes", async () => {
    mkdirSync(path.join(dirs.publicDir, "blog", "a"));
    asset(`a/${diagramHash(DIAGRAM)}.svg`, '<svg viewBox="0 0 900 10"></svg>');
    write("a.mdx", fence(DIAGRAM));
    const out = await html(load()[0]);
    expect(out).toContain(`/blog/a/${diagramHash(DIAGRAM)}.svg`);
    expect(out).toContain('alt="Two boxes"');
    write("a.mdx", fence(`${DIAGRAM}\n  B --> C`));
    expect(load).toThrow(/npm run blog:diagrams/);
  });
});

describe("rendering", () => {
  const body =
    "# Head\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\n[out](https://example.com)";

  it.each(["md", "mdx"])("renders a .%s article", async (format) => {
    write(`a.${format}`, body);
    const out = await html(load()[0]);
    expect(out).toMatch(/<h2[^>]*>Head<\/h2>/);
    expect(out).toContain("<table");
    expect(out).toContain('rel="noopener noreferrer"');
  });

  it("never renders raw HTML from .md", async () => {
    write("a.md", '<script>alert(1)</script>\n\nA <b onclick="x()">b</b>.');
    const out = await html(load()[0]);
    expect(out).not.toMatch(/<script|<b |onclick/);
  });

  it("gives .mdx the Callout and nothing else", async () => {
    write("a.mdx", '<Callout title="Tip">\n  Read this.\n</Callout>');
    expect(await html(load()[0])).toContain("Read this.");
    for (const bad of [
      "<img src='/x.png' />",
      "import x from 'y'",
      "{process.env.HOME}",
    ]) {
      write("a.mdx", bad);
      expect(load).toThrow(/a\.mdx: .*(not allowed|does not parse)/);
    }
  });

  it("escapes < in the structured data", () => {
    write("a.md", "Text.", { title: '"</script><b>"' });
    expect(articleJsonLd(load()[0])).not.toContain("<");
  });
});

describe("drafts", () => {
  beforeEach(() => {
    write("live.md", "Text.");
    write("wip.md", "Text.", { draft: "true" });
  });

  const slugs = (list: { slug?: string; url?: string }[]) =>
    list.map((item) => item.slug ?? new URL(item.url ?? "").pathname);

  it("keeps them out of a production build", () => {
    expect(slugs(visibleArticles(dirs))).toEqual(["live"]);
    expect(slugs(blogSitemap(dirs))).toEqual(["/blog", "/blog/live"]);
    expect(blogRobots(dirs)).toBeUndefined();
  });

  it("shows them on a deploy preview, unindexed and outside the sitemap", () => {
    vi.stubEnv("CONTEXT", "deploy-preview");
    expect(slugs(visibleArticles(dirs))).toEqual(["live", "wip"]);
    expect(slugs(blogSitemap(dirs))).toEqual(["/blog", "/blog/live"]);
    const wip = load().find((article) => article.slug === "wip")!;
    expect(articleMetadata(wip, dirs).robots).toEqual(NO_INDEX);
  });

  it("noindexes the blog and empties the sitemap with nothing published", () => {
    rmSync(path.join(dirs.content, "live.md"));
    expect(blogRobots(dirs)).toEqual(NO_INDEX);
    expect(blogSitemap(dirs)).toEqual([]);
  });
});

describe("committed articles", () => {
  it("all load and render", async () => {
    const articles = loadArticles();
    expect(articles.length).toBeGreaterThan(0);
    for (const article of articles) {
      expect((await html(article)).length).toBeGreaterThan(500);
    }
  });

  it("prerender only the published ones in production", () => {
    const published = publishedArticles().map(({ slug }) => ({ slug }));
    expect(generateStaticParams()).toEqual(published);
    expect(published.length).toBe(
      loadArticles().filter((article) => !article.draft).length,
    );
  });
});
