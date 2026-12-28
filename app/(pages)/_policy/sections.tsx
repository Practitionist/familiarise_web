import {
  Children,
  cloneElement,
  Fragment,
  isValidElement,
  type ReactNode,
} from "react";

export interface PolicySectionLink {
  id: string;
  title: string;
}

/** A heading with the text under it, for a page that builds its sections as parts. */
export function PolicySection({
  id,
  title,
  children,
}: Readonly<{ id?: string; title: string; children: ReactNode }>) {
  return (
    <>
      <h2 id={id}>{title}</h2>
      {children}
    </>
  );
}

function textOf(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  return isValidElement<{ children?: ReactNode }>(node)
    ? textOf(node.props.children)
    : "";
}

/** Leaves the section number out, so renumbering a policy keeps its links. */
const slug = (title: string) =>
  title
    .toLowerCase()
    .replace(/^\d+\.\s*/, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

/**
 * Gives every section heading (an `h2` or a `PolicySection` among the direct
 * children) an id, and lists them for the "On this page" menu.
 */
export function withSectionIds(children: ReactNode): {
  sections: PolicySectionLink[];
  content: ReactNode;
} {
  const sections: PolicySectionLink[] = [];
  const visit = (nodes: ReactNode): ReactNode =>
    Children.map(nodes, (node) => {
      if (
        !isValidElement<{ children?: ReactNode; id?: string; title?: string }>(
          node,
        )
      ) {
        return node;
      }
      if (node.type === Fragment) return visit(node.props.children);
      let title: string;
      if (node.type === "h2") title = textOf(node.props.children);
      else if (node.type === PolicySection) title = node.props.title ?? "";
      else return node;
      const id = node.props.id ?? slug(title);
      sections.push({ id, title });
      return cloneElement(node, { id });
    });
  const content = visit(children);
  return { sections, content };
}
