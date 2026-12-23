import { existsSync, readdirSync } from "node:fs";
import path from "node:path";

import type { createProcessor } from "@mdx-js/mdx";
import { format, resolveConfig } from "prettier";
import { isPair, isScalar, parseDocument, visit } from "yaml";
import { z } from "zod";

import { INQUIRY_CATEGORIES } from "../../app/(pages)/constants";
import { supportCategories } from "../../app/support/_data/support-categories";
import type {
  SupportArticle,
  SupportSection,
} from "../../app/support/_data/support-content";
import {
  parseBody,
  readSources,
  type MarkdownNode,
  type MarkdownSource,
} from "../content/markdown";

export const GENERATED_FILE = "app/support/_data/help-articles.generated.ts";

const text = z.string().trim().min(1);

const headerSchema = z.strictObject({
  title: text,
  excerpt: text,
  updated: z
    .string()
    .regex(
      /^(January|February|March|April|May|June|July|August|September|October|November|December) \d{4}$/,
      'must look like "September 2026"',
    ),
  contactCategory: z.enum(
    INQUIRY_CATEGORIES.map(({ value }) => value).filter(Boolean),
  ),
  related: z.array(z.string().regex(/^[a-z0-9-]+\/[a-z0-9-]+$/)),
  order: z.number().int().positive(),
});

/** YAML reads a `#` after a space as a comment, which silently cuts an unquoted value. */
function refuseCutValues(file: string, header: string): void {
  visit(parseDocument(header), {
    Scalar(key, node, path) {
      if (key === "key" || node.type !== "PLAIN" || !node.range) return;
      const rest = header.slice(node.range[1]).split("\n", 1)[0];
      if (!/^[ \t]*#/.test(rest)) return;
      const pair = path.findLast((part) => isPair(part));
      const field =
        pair && isScalar(pair.key) ? String(pair.key.value) : "header";
      throw new Error(
        `${file}: ${field}: YAML drops everything from "#"; put the value in quotes`,
      );
    },
  });
}

/** GFM links a bare email or web address by itself, so its text is its address. */
function isBareAddress(node: MarkdownNode): boolean {
  const [first, ...rest] = node.children ?? [];
  if (node.type !== "link" || first?.type !== "text" || rest.length) {
    return false;
  }
  // A written link, [text](address) or <address>, has a character before its text.
  if (first.position?.start.offset !== node.position?.start.offset)
    return false;
  const text = first.value ?? "";
  return [text, `mailto:${text}`, `http://${text}`].includes(node.url ?? "");
}

/** Plain text only: the article model has no links, emphasis, code or HTML. */
function plainText(file: string, node: MarkdownNode): string {
  return (node.children ?? [])
    .map((child) => {
      if (isBareAddress(child)) return child.children?.[0]?.value ?? "";
      if (child.type !== "text") {
        throw new Error(
          `${file}: "${child.type}" is not supported; plain text`,
        );
      }
      return (child.value ?? "").replace(/\n/g, " ");
    })
    .join("");
}

function listItems(file: string, list: MarkdownNode): string[] {
  if (list.ordered) {
    throw new Error(`${file}: numbered lists are not supported`);
  }
  return (list.children ?? []).map((item) => {
    const [first, ...rest] = item.children ?? [];
    if (
      typeof item.checked === "boolean" ||
      first?.type !== "paragraph" ||
      rest.length
    ) {
      throw new Error(`${file}: a list item is one line of plain text`);
    }
    return plainText(file, first);
  });
}

function sections(file: string, tree: MarkdownNode): SupportSection[] {
  const result: SupportSection[] = [];
  for (const node of tree.children ?? []) {
    if (node.type === "heading" && node.depth === 2) {
      result.push({ heading: plainText(file, node), paragraphs: [] });
      continue;
    }
    const section = result.at(-1);
    if (!section) {
      throw new Error(`${file}: the body starts with a "## " heading`);
    }
    if (section.list) {
      throw new Error(`${file}: a list ends its section; add a "## " heading`);
    }
    if (node.type === "paragraph") {
      section.paragraphs.push(plainText(file, node));
    } else if (node.type === "list") {
      section.list = listItems(file, node);
    } else {
      throw new Error(`${file}: "${node.type}" is not supported`);
    }
  }
  if (!result.length || result.some((s) => !s.paragraphs.length && !s.list)) {
    throw new Error(`${file}: every article needs sections with text`);
  }
  return result;
}

function article(
  category: string,
  source: MarkdownSource,
  processorFor: typeof createProcessor,
): { order: number; value: SupportArticle } {
  const file = `${category}/${source.file}`;
  if (source.format !== "md") {
    throw new Error(`${file}: help articles are .md`);
  }
  refuseCutValues(file, source.headerText);
  const parsed = headerSchema.safeParse(source.header);
  if (!parsed.success) {
    const issues = parsed.error.issues.map(
      (issue) => `${issue.path.join(".") || "header"}: ${issue.message}`,
    );
    throw new Error(`${file}: ${issues.join("; ")}`);
  }
  const { order, title, excerpt, updated, contactCategory, related } =
    parsed.data;
  const tree = parseBody({ ...source, file }, processorFor);
  return {
    order,
    value: {
      slug: source.slug,
      category,
      title,
      excerpt,
      updated,
      contactCategory,
      related,
      sections: sections(file, tree),
    },
  };
}

/** Categories in `supportCategories` order, each one's articles in its `order`. */
export function loadHelpArticles(
  contentDir: string,
  processorFor: typeof createProcessor,
): SupportArticle[] {
  if (!existsSync(contentDir)) return [];
  const slugs = supportCategories.map((c) => c.slug);
  const folders = readdirSync(contentDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
  const unknown = folders.find((name) => !slugs.includes(name));
  if (unknown) {
    throw new Error(
      `content/help/${unknown}: unknown category; add it to supportCategories`,
    );
  }
  return slugs
    .filter((slug) => folders.includes(slug))
    .flatMap((category) => {
      const found = readSources(path.join(contentDir, category))
        .map((source) => article(category, source, processorFor))
        .sort((a, b) => a.order - b.order);
      if (new Set(found.map((a) => a.order)).size !== found.length) {
        throw new Error(`${category}: two articles share an "order"`);
      }
      return found.map((a) => a.value);
    });
}

const ref = (a: SupportArticle) => `${a.category}/${a.slug}`;

export async function renderHelpModule(
  root: string,
  processorFor: typeof createProcessor,
): Promise<string> {
  const contentDir = path.join(root, "content", "help");
  const articles = loadHelpArticles(contentDir, processorFor);
  const known = new Set(articles.map(ref));
  for (const a of articles) {
    const missing = a.related.find((target) => !known.has(target));
    if (missing) {
      throw new Error(`${ref(a)}.md: related "${missing}" does not exist`);
    }
  }
  const file = path.join(root, GENERATED_FILE);
  return format(
    `// Generated from content/help by \`npm run help:generate\`; do not edit.
import type { SupportArticle } from "./support-content";

export const generatedHelpArticles: SupportArticle[] = ${JSON.stringify(articles)};
`,
    { ...(await resolveConfig(file)), filepath: file },
  );
}
