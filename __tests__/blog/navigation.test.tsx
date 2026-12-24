// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ArticleBody } from "@/components/blog/ArticleBody";
import { BlogHome } from "@/components/blog/BlogHome";
import { BlogSidebar } from "@/components/blog/BlogSidebar";
import { loadArticles, visibleArticles, type Article } from "@/lib/blog/loader";

let content: string;
const dirs = () => ({ content, publicDir: content });

beforeEach(() => {
  vi.stubEnv("CONTEXT", "production");
  content = mkdtempSync(path.join(tmpdir(), "blog-nav-"));
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(content, { recursive: true, force: true });
});

function write(file: string, title: string, body: string, draft = false) {
  writeFileSync(
    path.join(content, file),
    `---
title: ${title}
description: D
date: 2026-02-28
author: familiarise-team
category: technology
subcategory: system-design
tags: [one]
draft: ${draft}
---

${body}
`,
  );
}

const bodyIds = async (article: Article) =>
  [
    ...renderToStaticMarkup(await ArticleBody({ article })).matchAll(
      /<h[23] id="([^"]+)"/g,
    ),
  ].map((match) => match[1]);

describe("heading ids", () => {
  const body = [
    "## Set `up` the *cache*",
    "### Cost",
    "## Cost",
    "## Cost 2",
    "# Cost",
  ].join("\n\n");

  it("are unique and the same for .md and .mdx", async () => {
    write("a.md", "A", body);
    write("b.mdx", "B", body);
    const expected = [
      "set-up-the-cache",
      "cost",
      "cost-2",
      "cost-2-2",
      "cost-3",
    ];
    for (const article of loadArticles(dirs())) {
      expect(article.headings.map(({ id }) => id)).toEqual(expected);
      expect(article.headings[0].text).toBe("Set up the cache");
      expect(await bodyIds(article)).toEqual(expected);
    }
  });

  it("match the body for every committed article", async () => {
    for (const article of loadArticles()) {
      expect(await bodyIds(article), article.slug).toEqual(
        article.headings.map(({ id }) => id),
      );
    }
  });
});

describe("listings", () => {
  const render = () => {
    const articles = visibleArticles(dirs());
    return renderToStaticMarkup(
      <>
        <BlogHome articles={articles} />
        <BlogSidebar articles={articles} current="live" />
      </>,
    );
  };

  it("leave out drafts and empty categories, and mark the current page", () => {
    write("live.md", "Shown article", "Text.");
    write("wip.md", "Hidden draft", "Text.", true);
    const html = render();
    expect(html).toContain("Shown article");
    expect(html).not.toContain("Hidden draft");
    expect(html).toContain('id="technology"');
    expect(html).toContain('id="system-design"');
    expect(html).not.toMatch(/AI and agents|Finance|SaaS metrics/);
    expect(html).toContain('aria-current="page"');
  });

  it("say so when nothing is published", () => {
    write("wip.md", "Hidden draft", "Text.", true);
    expect(render()).toContain("No articles yet.");
  });
});
