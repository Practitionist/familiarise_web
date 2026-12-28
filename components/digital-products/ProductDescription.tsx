import Markdown, { type Components } from "react-markdown";
import rehypeSanitize, { type Options } from "rehype-sanitize";

import {
  DESCRIPTION_ELEMENTS,
  descriptionLinkHref,
} from "@/lib/digital-products/description";

// The allow-list: these elements, a link's address, a numbered list's start and nothing else.
const SANITIZE_SCHEMA: Options = {
  tagNames: [...DESCRIPTION_ELEMENTS],
  attributes: { a: ["href"], ol: [["start", /^\d+$/]] },
  protocols: { href: ["http", "https"] },
  strip: ["script", "style"],
};

type HastNode = {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
};

const isBlock = (node?: HastNode) =>
  node?.type === "element" &&
  /^(?:p|h[1-6]|ul|ol|li)$/.test(node.tagName ?? "");
// A whitespace-only text node at a list's edge or beside a block is source layout, not a line break.
const isLayoutBreak = (node: HastNode, index: number, siblings: HastNode[]) =>
  node.type === "text" &&
  !node.value?.trim() &&
  (index === 0 ||
    index === siblings.length - 1 ||
    isBlock(siblings[index - 1]) ||
    isBlock(siblings[index + 1]));

function prepare(node: HastNode) {
  const href = node.properties?.href;
  // The sanitizer matches schemes case-sensitively, so an http(s) scheme is lower-cased before it runs.
  if (node.tagName === "a" && node.properties && typeof href === "string") {
    node.properties.href = href.replace(/^https?:/i, (scheme) =>
      scheme.toLowerCase(),
    );
  }
  if (!node.children) return;
  if (node.tagName === "ul" || node.tagName === "ol" || node.tagName === "li") {
    node.children = node.children.filter(
      (c, i, all) => !isLayoutBreak(c, i, all),
    );
  }
  // HTML is shown as the seller typed it, never as an element; an HTML block reads as a paragraph.
  node.children = node.children.map((child) => {
    if (child.type !== "raw") return child;
    const text = { type: "text", value: child.value };
    return node.type === "root"
      ? { type: "element", tagName: "p", properties: {}, children: [text] }
      : text;
  });
  for (const child of node.children) prepare(child);
}

function rehypePrepare() {
  return (tree: HastNode) => prepare(tree);
}

const HEADING = "font-headline text-2xl font-extrabold leading-tight";

// The page's own h1 is the title, so a description's headings start at h2.
const COMPONENTS: Components = {
  h1: ({ children }) => <h2 className={HEADING}>{children}</h2>,
  h2: ({ children }) => <h2 className={HEADING}>{children}</h2>,
  h3: ({ children }) => <h3 className="font-bold">{children}</h3>,
  h4: ({ children }) => <h3 className="font-bold">{children}</h3>,
  h5: ({ children }) => <h3 className="font-bold">{children}</h3>,
  h6: ({ children }) => <h3 className="font-bold">{children}</h3>,
  // A single line break in the text stays a line break, as in a plain description.
  p: ({ children }) => <p className="whitespace-pre-line">{children}</p>,
  ul: ({ children }) => (
    <ul className="list-disc space-y-1 pl-5">{children}</ul>
  ),
  // A list item's continuation line stays a line break too.
  li: ({ children }) => <li className="whitespace-pre-line">{children}</li>,
  ol: ({ start, children }) => (
    <ol start={start} className="list-decimal space-y-1 pl-5">
      {children}
    </ol>
  ),
  a: ({ href, children }) =>
    href ? (
      <a
        href={href}
        target="_blank"
        rel="nofollow noopener noreferrer ugc"
        className="font-bold underline underline-offset-4"
      >
        {children}
      </a>
    ) : (
      <>{children}</>
    ),
};

/** A seller's description, rendered on the server from its Markdown subset. */
export function ProductDescription({
  markdown,
}: Readonly<{ markdown: string }>) {
  return (
    <div className="max-w-[34em] space-y-4 break-words text-fluid-lg leading-relaxed">
      <Markdown
        allowedElements={DESCRIPTION_ELEMENTS}
        unwrapDisallowed
        rehypePlugins={[rehypePrepare, [rehypeSanitize, SANITIZE_SCHEMA]]}
        urlTransform={descriptionLinkHref}
        components={COMPONENTS}
      >
        {markdown}
      </Markdown>
    </div>
  );
}
