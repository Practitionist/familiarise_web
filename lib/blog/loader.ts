import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { createProcessor } from "@mdx-js/mdx";

import {
  parseBody,
  readSources,
  walk,
  type MarkdownNode,
  type MarkdownSource,
} from "../content/markdown";
import { assignHeadingIds, type Heading } from "./headings";
import { articleHeaderSchema, type ArticleHeader } from "./schema";
import { diagramHash, diagramTitle, mermaidFences } from "./source";

export type Diagram = { src: string; alt: string; width: number | null };

export type Article = ArticleHeader &
  Pick<MarkdownSource, "slug" | "format" | "body"> & {
    /** Mermaid fence hash to the committed picture of it. */
    diagrams: Record<string, Diagram>;
    headings: Heading[];
  };

export type BlogDirs = { content: string; publicDir: string };

export const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

const defaultDirs = (): BlogDirs => ({
  content: path.join(process.cwd(), "content", "blog"),
  publicDir: path.join(process.cwd(), "public"),
});

function checkImage(
  file: string,
  publicDir: string,
  src: string,
  alt: string | null | undefined,
) {
  const fail = (reason: string) => {
    throw new Error(`${file}: image "${src}" ${reason}`);
  };
  if (!src.startsWith("/blog/") || src.split("/").includes("..")) {
    fail("must be a file under /blog/ in public/");
  }
  if (!alt?.trim()) fail("has no alt text");
  const onDisk = path.join(publicDir, src);
  if (!existsSync(onDisk)) fail("does not exist in public/");
  if (statSync(onDisk).size > MAX_IMAGE_BYTES) fail("is larger than 4 MB");
  if (src.endsWith(".excalidraw.svg")) {
    if (!existsSync(onDisk.replace(/\.svg$/, ""))) {
      fail("has no .excalidraw source file beside it");
    }
  }
}

/** MDX may use Markdown and `Callout` only: no imports, expressions or other JSX. */
function checkMdxNode(file: string, node: MarkdownNode) {
  const isComment = /^\s*(\/\*[\s\S]*\*\/\s*)?$/.test(node.value ?? "");
  if (node.type === "mdxjsEsm") {
    throw new Error(`${file}: import and export are not allowed`);
  }
  if (/^mdx(Flow|Text)Expression$/.test(node.type) && !isComment) {
    throw new Error(`${file}: {expressions} are not allowed`);
  }
  if (node.type.startsWith("mdxJsx") && node.name !== "Callout") {
    throw new Error(
      `${file}: <${node.name ?? ""}> is not allowed; only <Callout> is`,
    );
  }
}

function svgWidth(file: string): number | null {
  const viewBox = /viewBox="[\d.-]+ [\d.-]+ ([\d.]+) [\d.]+"/.exec(
    readFileSync(file, "utf8"),
  );
  return viewBox ? Math.round(Number(viewBox[1])) : null;
}

function loadArticle(source: MarkdownSource, publicDir: string): Article {
  const { slug, format, body, file } = source;
  const parsed = articleHeaderSchema.safeParse(source.header);
  if (!parsed.success) {
    const issues = parsed.error.issues.map(
      (issue) => `${issue.path.join(".") || "header"}: ${issue.message}`,
    );
    throw new Error(`${file}: ${issues.join("; ")}`);
  }
  const header = parsed.data;
  if (header.cover) {
    checkImage(file, publicDir, header.cover.src, header.cover.alt);
  }

  const tree = parseBody(source, createProcessor);
  const definitions = new Map<string, string>();
  walk(tree, (node) => {
    if (node.type === "definition") {
      definitions.set(node.identifier ?? "", node.url ?? "");
    }
  });
  walk(tree, (node) => {
    if (format === "mdx") checkMdxNode(file, node);
    if (node.type === "image") {
      checkImage(file, publicDir, node.url ?? "", node.alt);
    }
    if (node.type === "imageReference") {
      const url = definitions.get(node.identifier ?? "") ?? "";
      checkImage(file, publicDir, url, node.alt);
    }
  });

  const diagrams: Article["diagrams"] = {};
  mermaidFences(tree).forEach((fence, index) => {
    const alt = diagramTitle(fence);
    if (!alt) {
      throw new Error(`${file}: diagram ${index + 1} has no "accTitle:" line`);
    }
    const hash = diagramHash(fence);
    const src = `/blog/${slug}/${hash}.svg`;
    const onDisk = path.join(publicDir, src);
    if (!existsSync(onDisk)) {
      throw new Error(
        `${file}: diagram "${alt}" has no up-to-date picture; run \`npm run blog:diagrams\``,
      );
    }
    checkImage(file, publicDir, src, alt);
    diagrams[hash] = { src, alt, width: svgWidth(onDisk) };
  });

  const headings = assignHeadingIds(tree);
  return { ...header, slug, format, body, diagrams, headings };
}

/** Every article, drafts included, newest first. Throws on the first invalid file. */
export function loadArticles(dirs: BlogDirs = defaultDirs()): Article[] {
  return readSources(dirs.content)
    .map((source) => loadArticle(source, dirs.publicDir))
    .sort(
      (a, b) => b.date.localeCompare(a.date) || a.slug.localeCompare(b.slug),
    );
}

/** Drafts are readable on Netlify deploy previews and in local development only. */
function showDrafts(): boolean {
  return (
    process.env.CONTEXT === "deploy-preview" ||
    process.env.NODE_ENV === "development"
  );
}

export function publishedArticles(dirs?: BlogDirs): Article[] {
  return loadArticles(dirs).filter((article) => !article.draft);
}

export function visibleArticles(dirs?: BlogDirs): Article[] {
  return showDrafts() ? loadArticles(dirs) : publishedArticles(dirs);
}
