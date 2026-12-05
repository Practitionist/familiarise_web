/**
 * A product description is stored as text in a small Markdown subset: bold,
 * italics, two heading levels, lists and links. This file holds what the page
 * renderer, the meta description and the editor toolbar share.
 */

/** Every element a rendered description may contain; anything else is dropped or unwrapped to its text. */
export const DESCRIPTION_ELEMENTS = [
  "p",
  "br",
  "strong",
  "em",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "ul",
  "ol",
  "li",
  "a",
] as const;

/** The link target a description may carry: an absolute http or https URL, else none. */
export function descriptionLinkHref(url: string): string | undefined {
  return /^https?:\/\/\S+$/i.test(url) ? url : undefined;
}

/** A description as one line of plain text, for a meta description or a preview. */
export function descriptionPlainText(markdown: string): string {
  return (
    markdown
      // Images keep their alt text and links their label.
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/<[^>]*>/g, "")
      // Heading, list and quote markers at the start of a line.
      .replace(
        /^[ \t]{0,3}(?:#{1,6}[ \t]+|[-*+][ \t]+|\d+[.)][ \t]+|>[ \t]?)/gm,
        "",
      )
      .replace(/\*\*([^*]+)\*\*/g, "$1")
      .replace(/\*([^*]+)\*/g, "$1")
      // Underscores inside a word are part of the word.
      .replace(/(?<![A-Za-z0-9])__([^_]+)__(?![A-Za-z0-9])/g, "$1")
      .replace(/(?<![A-Za-z0-9])_([^_]+)_(?![A-Za-z0-9])/g, "$1")
      .replace(/\s+/g, " ")
      .trim()
  );
}

export type DescriptionFormat = "bold" | "italic" | "heading" | "list" | "link";

export interface DescriptionEdit {
  value: string;
  /** The selection to restore after the edit. */
  selectionStart: number;
  selectionEnd: number;
}

const LINK_PLACEHOLDER = "https://";

function wrap(
  value: string,
  start: number,
  end: number,
  marker: string,
  fallback: string,
): DescriptionEdit {
  const selected = value.slice(start, end) || fallback;
  const next =
    value.slice(0, start) + marker + selected + marker + value.slice(end);
  return {
    value: next,
    selectionStart: start + marker.length,
    selectionEnd: start + marker.length + selected.length,
  };
}

/** Puts `prefix` before every line the selection touches, replacing a heading or list marker already there. */
function prefixLines(
  value: string,
  start: number,
  end: number,
  prefix: string,
): DescriptionEdit {
  const blockStart = value.lastIndexOf("\n", start - 1) + 1;
  const newline = value.indexOf("\n", end);
  const blockEnd = newline === -1 ? value.length : newline;
  const lines = value
    .slice(blockStart, blockEnd)
    .split("\n")
    .map(
      (line) =>
        prefix +
        line.replace(/^(?:#{1,6}[ \t]+|[-*+][ \t]+|\d+[.)][ \t]+)/, ""),
    );
  const block = lines.join("\n");
  return {
    value: value.slice(0, blockStart) + block + value.slice(blockEnd),
    selectionStart: blockStart,
    selectionEnd: blockStart + block.length,
  };
}

/** The textarea's next value and selection after one toolbar button. */
export function applyDescriptionFormat(
  value: string,
  selectionStart: number,
  selectionEnd: number,
  format: DescriptionFormat,
): DescriptionEdit {
  const start = Math.max(0, Math.min(selectionStart, selectionEnd));
  const end = Math.min(value.length, Math.max(selectionStart, selectionEnd));
  switch (format) {
    case "bold":
      return wrap(value, start, end, "**", "bold text");
    case "italic":
      return wrap(value, start, end, "*", "italic text");
    case "heading":
      return prefixLines(value, start, end, "## ");
    case "list":
      return prefixLines(value, start, end, "- ");
    case "link": {
      const label = value.slice(start, end) || "link text";
      const before = `${value.slice(0, start)}[${label}](`;
      return {
        value: `${before}${LINK_PLACEHOLDER})${value.slice(end)}`,
        // The address is selected, ready to be pasted over.
        selectionStart: before.length,
        selectionEnd: before.length + LINK_PLACEHOLDER.length,
      };
    }
  }
}
