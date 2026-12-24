/**
 * A react-pdf stand-in that keeps each rendered document tree, and a walker
 * that reads every Text line from it. Use with
 * `vi.mock("@react-pdf/renderer", async () => (await vi.importActual("../fixtures/react-pdf-lines")).reactPdfMock)`.
 */

type Node = unknown;

export const renderedPdfDocs: Node[] = [];

export const reactPdfMock = {
  Document: "Document",
  Page: "Page",
  View: "View",
  Text: "Text",
  Image: "Image",
  StyleSheet: { create: <T>(s: T) => s },
  Font: { register: () => undefined },
  renderToBuffer: async (doc: Node) => {
    renderedPdfDocs.push(doc);
    return new Uint8Array([37, 80, 68, 70]);
  },
};

/** Every Text line of a react-pdf tree, function components expanded. */
export function pdfLines(node: Node, out: string[] = []): string[] {
  const flat = (n: Node): string => {
    if (typeof n === "string" || typeof n === "number") return String(n);
    if (Array.isArray(n)) return n.map(flat).join("");
    if (!n || typeof n !== "object") return "";
    const { type, props } = n as { type: unknown; props: { children?: Node } };
    if (typeof type === "function") return flat(type(props));
    return flat(props?.children);
  };
  if (Array.isArray(node)) node.forEach((n) => pdfLines(n, out));
  else if (node && typeof node === "object") {
    const { type, props } = node as {
      type: unknown;
      props: { children?: Node };
    };
    if (typeof type === "function") pdfLines(type(props), out);
    else if (type === "Text") out.push(flat(props.children));
    else pdfLines(props?.children, out);
  }
  return out;
}

/** The Text lines of the one document `render` produces. */
export async function linesOfRender(
  render: () => Promise<unknown>,
): Promise<string[]> {
  renderedPdfDocs.length = 0;
  await render();
  return pdfLines(renderedPdfDocs[0]);
}
