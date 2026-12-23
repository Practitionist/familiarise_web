import { walk, type MarkdownNode } from "../content/markdown";

export type Heading = { id: string; text: string; level: 2 | 3 };

type HeadingNode = MarkdownNode & { data?: object };

function plainText(node: MarkdownNode): string {
  if (node.type === "text" || node.type === "inlineCode") {
    return node.value ?? "";
  }
  return (node.children ?? []).map(plainText).join("");
}

const slugify = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .trim()
    .replace(/\s+/g, "-") || "section";

/**
 * Gives every h1–h3 node its id and returns them in order. The loader's list and
 * the rendered body both come from here, so they cannot disagree.
 */
export function assignHeadingIds(tree: MarkdownNode): Heading[] {
  const headings: Heading[] = [];
  const used = new Set<string>();
  walk(tree, (node: HeadingNode) => {
    if (node.type !== "heading" || (node.depth ?? 0) > 3) return;
    const text = plainText(node).trim();
    const base = slugify(text);
    let id = base;
    for (let n = 2; used.has(id); n++) id = `${base}-${n}`;
    used.add(id);
    node.data = { ...node.data, hProperties: { id } };
    headings.push({ id, text, level: node.depth === 3 ? 3 : 2 });
  });
  return headings;
}

export function remarkHeadingIds() {
  return (tree: MarkdownNode) => {
    assignHeadingIds(tree);
  };
}
