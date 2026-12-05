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

type HastNode = { type: string; children?: HastNode[] };

function rawToText(node: HastNode) {
  if (node.type === "raw") node.type = "text";
  for (const child of node.children ?? []) rawToText(child);
}

// HTML in a description is shown as the seller typed it; it never becomes an element.
function rehypeRawAsText() {
  return (tree: HastNode) => rawToText(tree);
}

// The page's own h1 is the title, so a description's headings start at h2.
const COMPONENTS: Components = {
  h1: ({ children }) => <h2 className="text-base font-semibold">{children}</h2>,
  h2: ({ children }) => <h2 className="text-base font-semibold">{children}</h2>,
  h3: ({ children }) => <h3 className="font-semibold">{children}</h3>,
  h4: ({ children }) => <h3 className="font-semibold">{children}</h3>,
  h5: ({ children }) => <h3 className="font-semibold">{children}</h3>,
  h6: ({ children }) => <h3 className="font-semibold">{children}</h3>,
  // A single line break in the text stays a line break, as in a plain description.
  p: ({ children }) => <p className="whitespace-pre-line">{children}</p>,
  ul: ({ children }) => (
    <ul className="list-disc space-y-1 pl-5">{children}</ul>
  ),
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
        className="font-medium underline underline-offset-4"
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
    <div className="space-y-3 break-words text-sm leading-relaxed">
      <Markdown
        allowedElements={DESCRIPTION_ELEMENTS}
        unwrapDisallowed
        rehypePlugins={[rehypeRawAsText, [rehypeSanitize, SANITIZE_SCHEMA]]}
        urlTransform={descriptionLinkHref}
        components={COMPONENTS}
      >
        {markdown}
      </Markdown>
    </div>
  );
}
