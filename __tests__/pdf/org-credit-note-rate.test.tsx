/**
 * @jest-environment node
 */

/**
 * A B2B credit note prints the original supply's rate beside each tax head it
 * reverses (CGST Rule 53(1A)(h)), never a ratio of its own rounded amounts.
 */

type Node = unknown;
const mockPdfDocs: Node[] = [];
jest.mock("@react-pdf/renderer", () => ({
  Document: "Document",
  Page: "Page",
  View: "View",
  Text: "Text",
  Image: "Image",
  StyleSheet: { create: <T,>(s: T) => s },
  Font: { register: () => undefined },
  renderToBuffer: async (doc: Node) => {
    mockPdfDocs.push(doc);
    return new Uint8Array([37, 80, 68, 70]);
  },
}));

import {
  renderOrgCreditNotePdf,
  type CreditNotePdfData,
} from "@/lib/pdf/credit-note-renderer";

/** Every Text line of a react-pdf tree, function components expanded. */
function pdfLines(node: Node, out: string[] = []): string[] {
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

const note = (heads: {
  igstPaise: number;
  cgstPaise: number;
  sgstPaise: number;
}): CreditNotePdfData => ({
  creditNoteNumber: "WIPRO-CN-2026-001",
  issuedAt: new Date("2027-02-10T05:00:00Z"),
  reason: "Refund",
  displayCurrency: "INR",
  subtotalPaise: 101,
  totalPaise: 101 + heads.igstPaise + heads.cgstPaise + heads.sgstPaise,
  originalInvoiceNumber: "WIPRO-2026-001",
  originalInvoiceDate: new Date("2027-02-02T05:00:00Z"),
  org: { name: "Wipro Limited", gstin: "29AABCW1234K1Z5" },
  supplier: {
    name: "Practitionist (OPC) Private Limited",
    gstin: "06AAFCF1234Q1ZN",
    address: "Gurgaon, Haryana",
    email: "billing@example.test",
  },
  ...heads,
});

async function linesOf(data: CreditNotePdfData) {
  mockPdfDocs.length = 0;
  await renderOrgCreditNotePdf(data);
  return pdfLines(mockPdfDocs[0]);
}

it("prints 18% beside reversed IGST, not 18 paise over 101", async () => {
  const lines = await linesOf(
    note({ igstPaise: 18, cgstPaise: 0, sgstPaise: 0 }),
  );
  expect(lines).toEqual(expect.arrayContaining(["IGST reversed @ 18%"]));
  expect(lines.join("\n")).not.toMatch(/17\.82/);
});

it("prints 9% beside each reversed half", async () => {
  const lines = await linesOf(
    note({ igstPaise: 0, cgstPaise: 9, sgstPaise: 9 }),
  );
  expect(lines).toEqual(
    expect.arrayContaining(["CGST reversed @ 9%", "SGST reversed @ 9%"]),
  );
});
