import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import type { createProcessor } from "@mdx-js/mdx";
import remarkGfm from "remark-gfm";
import { parse as parseYaml } from "yaml";

export type MarkdownFormat = "md" | "mdx";

export type MarkdownSource = {
  slug: string;
  format: MarkdownFormat;
  file: string;
  header: unknown;
  headerText: string;
  body: string;
};

export type MarkdownNode = {
  type: string;
  name?: string | null;
  value?: string;
  lang?: string | null;
  url?: string;
  depth?: number;
  ordered?: boolean | null;
  checked?: boolean | null;
  alt?: string | null;
  identifier?: string;
  position?: { start: { offset?: number } };
  children?: MarkdownNode[];
};

const FILE_PATTERN = /^(.*)\.(md|mdx)$/;
const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function readSources(contentDir: string): MarkdownSource[] {
  if (!existsSync(contentDir)) return [];
  const seen = new Set<string>();
  return readdirSync(contentDir)
    .sort()
    .flatMap((name) => {
      const match = FILE_PATTERN.exec(name);
      if (!match) return [];
      const [, slug, format] = match;
      if (!SLUG_PATTERN.test(slug)) {
        throw new Error(`${name}: the file name must be lower-case kebab-case`);
      }
      if (seen.has(slug)) {
        throw new Error(`${name}: "${slug}" exists as both .md and .mdx`);
      }
      seen.add(slug);
      const text = readFileSync(path.join(contentDir, name), "utf8").replace(
        /\r\n/g,
        "\n",
      );
      const parts = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text);
      if (!parts) throw new Error(`${name}: missing the "---" header block`);
      let header: unknown;
      try {
        header = parseYaml(parts[1]);
      } catch (error) {
        throw new Error(`${name}: the header is not valid YAML`, {
          cause: error,
        });
      }
      return [
        {
          slug,
          format: format === "mdx" ? ("mdx" as const) : ("md" as const),
          file: name,
          header,
          headerText: parts[1],
          body: parts[2],
        },
      ];
    });
}

// The parser is passed in: the diagram script must import the ESM-only package itself.
export function parseBody(
  source: MarkdownSource,
  processorFor: typeof createProcessor,
): MarkdownNode {
  try {
    return processorFor({
      format: source.format,
      remarkPlugins: [remarkGfm],
    }).parse(source.body);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`${source.file}: body does not parse: ${reason}`, {
      cause: error,
    });
  }
}

export function walk(node: MarkdownNode, visit: (node: MarkdownNode) => void) {
  visit(node);
  for (const child of node.children ?? []) walk(child, visit);
}
