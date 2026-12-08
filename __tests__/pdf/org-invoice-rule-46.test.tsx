/**
 * @jest-environment node
 */

/**
 * The B2B tax invoice prints the Rule 46 particulars an issued invoice
 * carries: the rate beside each tax head (clause l), the place of supply with
 * the state's name (clause n) and the reverse-charge answer, "No" included
 * (clause p).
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
  renderOrgInvoicePdf,
  type OrgInvoicePdfData,
} from "@/lib/pdf/invoice-renderer";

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

const invoice = (heads: {
  placeOfSupply: string;
  igstPaise: number;
  cgstPaise: number;
  sgstPaise: number;
}): OrgInvoicePdfData => ({
  invoiceNumber: "WIPRO-2026-001",
  status: "ISSUED",
  displayCurrency: "INR",
  subtotalPaise: 10_000_000,
  totalPaise: 11_800_000,
  hsnCode: "999293",
  gstin: "29AABCW1234K1Z5",
  reverseCharge: false,
  issuedAt: new Date("2027-02-02T05:00:00Z"),
  dueDate: new Date("2027-03-04T05:00:00Z"),
  items: [
    {
      description: "Programme fee",
      quantity: 1,
      unitPrice: 10_000_000,
      paymentId: null,
      hsnCode: null,
    },
  ],
  org: { name: "Wipro Limited", gstin: "29AABCW1234K1Z5" },
  supplier: {
    name: "Practitionist (OPC) Private Limited",
    gstin: "06AAFCF1234Q1ZN",
    address: "Gurgaon, Haryana",
    email: "billing@example.test",
  },
  ...heads,
});

async function linesOf(data: OrgInvoicePdfData) {
  mockPdfDocs.length = 0;
  await renderOrgInvoicePdf(data);
  return pdfLines(mockPdfDocs[0]);
}

it("an inter-state invoice names the place of supply, the IGST rate and no reverse charge", async () => {
  const lines = await linesOf(
    invoice({
      placeOfSupply: "29",
      igstPaise: 1_800_000,
      cgstPaise: 0,
      sgstPaise: 0,
    }),
  );
  expect(lines).toEqual(
    expect.arrayContaining([
      "Place of supply: Karnataka (29)",
      "Reverse charge: No",
      "IGST @ 18%",
    ]),
  );
});

it("an intra-state invoice prints each half at 9%", async () => {
  const lines = await linesOf(
    invoice({
      placeOfSupply: "06",
      igstPaise: 0,
      cgstPaise: 900_000,
      sgstPaise: 900_000,
    }),
  );
  expect(lines).toEqual(
    expect.arrayContaining([
      "Place of supply: Haryana (06)",
      "CGST @ 9%",
      "SGST @ 9%",
    ]),
  );
});
