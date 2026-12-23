import { createHash } from "node:crypto";

import { walk, type MarkdownNode } from "../content/markdown";

export function mermaidFences(tree: MarkdownNode): string[] {
  const fences: string[] = [];
  walk(tree, (node) => {
    if (node.type === "code" && node.lang === "mermaid") {
      fences.push(node.value ?? "");
    }
  });
  return fences;
}

function normaliseDiagram(source: string): string {
  return source
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .trim();
}

export function diagramHash(source: string): string {
  return createHash("sha256")
    .update(normaliseDiagram(source))
    .digest("hex")
    .slice(0, 12);
}

export function diagramTitle(source: string): string | null {
  return /^[ \t]*accTitle[ \t]*:(.*)$/m.exec(source)?.[1].trim() || null;
}
