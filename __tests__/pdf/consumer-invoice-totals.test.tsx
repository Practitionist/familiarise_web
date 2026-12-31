/**
 * @vitest-environment node
 */

/**
 * A consumer invoice ends at the money the buyer paid: referral credits that
 * met part of the total are named under it.
 */

import { expect, it, vi } from "vitest";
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
  renderConsumerInvoicePdf,
  type ConsumerInvoicePdfData,
} from "@/lib/pdf/invoice-renderer";
import { linesOfRender } from "../fixtures/react-pdf-lines";

const invoice = (paidPaise: number): ConsumerInvoicePdfData => ({
  invoiceNumber: "FAM-2627-000001",
  issuedAt: new Date("2026-12-30T05:00:00Z"),
  supplyDate: new Date("2026-12-30T05:00:00Z"),
  sacCode: "999293",
  taxRateBps: 1800,
  taxableValuePaise: 90_000,
  discountPaise: 10_000,
  cgstPaise: 8_100,
  sgstPaise: 8_100,
  igstPaise: 0,
  totalPaise: 106_200,
  paidPaise,
  placeOfSupply: "06",
  placeOfSupplySource: "SUPPLIER_DEFAULT_12_2_B",
  supplier: {
    name: "Practitionist (OPC) Private Limited",
    gstin: "06AAFCF1234Q1ZN",
    address: "Gurgaon, Haryana",
    stateCode: "06",
  },
  buyer: { name: "Asha", email: "asha@example.test" },
});
const linesOf = (paidPaise: number) =>
  linesOfRender(() => renderConsumerInvoicePdf(invoice(paidPaise)));

it("names the credits and the money that met the total", async () => {
  const lines = await linesOf(56_200);
  const after = lines.slice(lines.indexOf("Total") + 1);
  expect(after.slice(1, 5).map((line) => line.replace(/[^\w. ]/g, ""))).toEqual(
    ["Paid with referral credits", "500.00", "Paid by you", "562.00"],
  );
});

it("prints neither line when the buyer paid all of it", async () => {
  expect((await linesOf(106_200)).join("\n")).not.toMatch(/Paid /);
});
