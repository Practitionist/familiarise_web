/**
 * @vitest-environment node
 */

/**
 * The B2B tax invoice prints the Rule 46 particulars an issued invoice
 * carries: the rate beside each tax head (clause l), the place of supply with
 * the state's name (clause n), the reverse-charge answer, "No" included
 * (clause p), and an export's endorsement (the export proviso).
 */

import { describe, expect, it, vi } from "vitest";
vi.mock(
  "@react-pdf/renderer",
  async () =>
    (
      await vi.importActual<typeof import("../fixtures/react-pdf-lines")>(
        "../fixtures/react-pdf-lines",
      )
    ).reactPdfMock,
);

import {
  renderOrgInvoicePdf,
  type OrgInvoicePdfData,
} from "@/lib/pdf/invoice-renderer";
import { linesOfRender } from "../fixtures/react-pdf-lines";
import { printedInvoiceParties } from "@/lib/payments/billing/invoice-parties";

const ON_PAYMENT_OF_IGST =
  "SUPPLY MEANT FOR EXPORT/SUPPLY TO SEZ UNIT OR SEZ DEVELOPER FOR AUTHORISED OPERATIONS ON PAYMENT OF INTEGRATED TAX";
const UNDER_LUT =
  "SUPPLY MEANT FOR EXPORT/SUPPLY TO SEZ UNIT OR SEZ DEVELOPER FOR AUTHORISED OPERATIONS UNDER BOND OR LETTER OF UNDERTAKING WITHOUT PAYMENT OF INTEGRATED TAX";

const invoice = (heads: {
  placeOfSupply: string;
  igstPaise: number;
  cgstPaise: number;
  sgstPaise: number;
}): OrgInvoicePdfData => ({
  invoiceNumber: "WIPRO-2026-001",
  status: "ISSUED",
  subtotalPaise: 10_000_000,
  totalPaise: 11_800_000,
  creditTaken: [],
  untaxedPaise: 0,
  lutNumber: null,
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

const linesOf = (data: OrgInvoicePdfData) =>
  linesOfRender(() => renderOrgInvoicePdf(data));

it("an invoice with a test number is headed as no tax invoice", async () => {
  const data = invoice({
    placeOfSupply: "29",
    igstPaise: 1_800_000,
    cgstPaise: 0,
    sgstPaise: 0,
  });
  expect(await linesOf(data)).toContain("TAX INVOICE");
  const lines = await linesOf({ ...data, invoiceNumber: "TEST_0A1B2C3D4E5" });
  expect(lines).toContain("TEST INVOICE, NOT A TAX INVOICE");
  expect(lines).not.toContain("TAX INVOICE");
});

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

it("one settled by credit note names the note and ₹0.00 received, and never says paid", async () => {
  const lines = await linesOf({
    ...invoice({
      placeOfSupply: "29",
      igstPaise: 1_800_000,
      cgstPaise: 0,
      sgstPaise: 0,
    }),
    status: "PAID",
    paidAt: new Date("2027-02-10T05:00:00Z"),
    credited: {
      byCreditNote: true,
      receivedPaise: 0,
      notes: [{ creditNoteNumber: "WIPRO-CN-1", totalPaise: 11_800_000 }],
    },
  });
  expect(lines).toEqual(
    expect.arrayContaining([
      "SETTLED BY CREDIT NOTE",
      "Settled: 10 Feb 2027",
      "Credit note WIPRO-CN-1",
      "-₹1,18,000.00",
      "Received",
      "₹0.00",
    ]),
  );
  expect(lines.join(" ")).not.toMatch(/paid/i);
});

it("credit from an earlier invoice is a line under a total that does not change, with the total after it", async () => {
  const heads = {
    placeOfSupply: "29",
    igstPaise: 1_800_000,
    cgstPaise: 0,
    sgstPaise: 0,
  };
  expect(await linesOf(invoice(heads))).not.toContain("Total after credit");
  const lines = await linesOf({
    ...invoice(heads),
    creditTaken: [{ invoiceNumber: "WIPRO-2026-000", amountPaise: 1_180_000 }],
  });
  const total = lines.indexOf("Total");
  expect(lines.slice(total, total + 6)).toEqual([
    "Total",
    "₹1,18,000.00",
    "Credit from earlier invoices (WIPRO-2026-000)",
    "-₹11,800.00",
    "Total after credit",
    "₹1,06,200.00",
  ]);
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

it("an export invoice names the place of supply as Other Country (96) and prints the buyer's foreign address", async () => {
  const parties = printedInvoiceParties({
    buyerGstin: null,
    buyerLegalName: "Acme Inc",
    buyerAddressLine1: "500 Howard Street",
    buyerAddressLine2: null,
    buyerCity: "San Francisco",
    buyerRegion: "California",
    buyerPostalCode: "94105",
    buyerCountryCode: "US",
    buyerStateCode: null,
    supplierName: "Practitionist (OPC) Private Limited",
    supplierGstin: "06AAFCF1234Q1ZN",
    supplierAddress: "Gurgaon, Haryana",
    supplierStateCode: "06",
  });
  const lines = await linesOf({
    ...invoice({
      placeOfSupply: "96",
      igstPaise: 0,
      cgstPaise: 0,
      sgstPaise: 0,
    }),
    gstin: null,
    totalPaise: 10_000_000,
    org: { name: "Acme Inc", address: parties?.buyer.address },
  });
  expect(lines).toEqual(
    expect.arrayContaining([
      "Place of supply: Other Country (96)",
      "500 Howard Street, San Francisco, California - 94105, United States",
    ]),
  );
});

describe("an export invoice's Rule 46 endorsement, from the tax it was issued with", () => {
  const exported = async (issued: {
    igstPaise: number;
    lutNumber: string | null;
    untaxedPaise?: number;
  }) =>
    linesOf({
      ...invoice({
        placeOfSupply: "96",
        cgstPaise: 0,
        sgstPaise: 0,
        ...issued,
      }),
      ...issued,
      untaxedPaise: issued.untaxedPaise ?? 0,
      gstin: null,
    });

  it("under a LUT", async () => {
    const lines = await exported({
      igstPaise: 0,
      lutNumber: "AD0604270012345",
    });
    expect(lines).toEqual(
      expect.arrayContaining([UNDER_LUT, "LUT: AD0604270012345"]),
    );
    expect(lines).not.toContain(ON_PAYMENT_OF_IGST);
  });

  it("on payment of IGST", async () => {
    const lines = await exported({ igstPaise: 1_800_000, lutNumber: null });
    expect(lines).toContain(ON_PAYMENT_OF_IGST);
    expect(lines).not.toContain(UNDER_LUT);
  });

  it("both, with the value under each rate, when one invoice bills both kinds", async () => {
    const lines = await exported({
      igstPaise: 900_000,
      lutNumber: "AD0604270012345",
      untaxedPaise: 4_000_000,
    });
    expect(lines).toEqual(
      expect.arrayContaining([ON_PAYMENT_OF_IGST, UNDER_LUT]),
    );
    const after = (label: string) => lines[lines.indexOf(label) + 1];
    expect(after("Value taxed at 18%")).toMatch(/60,000\.00/);
    expect(after("Value taxed at 0%")).toMatch(/40,000\.00/);
  });

  it("never on a domestic invoice", async () => {
    const lines = await linesOf(
      invoice({
        placeOfSupply: "29",
        igstPaise: 1_800_000,
        cgstPaise: 0,
        sgstPaise: 0,
      }),
    );
    expect(lines.join("\n")).not.toContain("SUPPLY MEANT FOR EXPORT");
  });
});
