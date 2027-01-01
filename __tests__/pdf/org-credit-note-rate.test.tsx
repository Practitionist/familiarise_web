/**
 * @vitest-environment node
 */

/**
 * A B2B credit note prints the original supply's rate beside each tax head it
 * reverses (CGST Rule 53(1A)(h)), never a ratio of its own rounded amounts.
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
  renderOrgCreditNotePdf,
  type CreditNotePdfData,
} from "@/lib/pdf/credit-note-renderer";
import { linesOfRender } from "../fixtures/react-pdf-lines";

const note = (heads: {
  igstPaise: number;
  cgstPaise: number;
  sgstPaise: number;
}): CreditNotePdfData => ({
  creditNoteNumber: "WIPRO-CN-2026-001",
  issuedAt: new Date("2027-02-10T05:00:00Z"),
  reason: "Refund",
  subtotalPaise: 101,
  untaxedPaise: 0,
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

const linesOf = (data: CreditNotePdfData) =>
  linesOfRender(() => renderOrgCreditNotePdf(data));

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

it("splits the taxable value when a whole-invoice note reverses two rates", async () => {
  const lines = await linesOf({
    ...note({ igstPaise: 1_620, cgstPaise: 0, sgstPaise: 0 }),
    subtotalPaise: 17_000,
    untaxedPaise: 8_000,
  });
  const after = (label: string) => lines[lines.indexOf(label) + 1];
  expect(after("of which taxed at 18%")).toMatch(/90\.00/);
  expect(after("of which taxed at 0%")).toMatch(/80\.00/);
});

it("only a real note says how it changes the tax of both sides", async () => {
  const data = note({ igstPaise: 18, cgstPaise: 0, sgstPaise: 0 });
  const taxEffect = /output tax liability|input tax credit/;
  expect((await linesOf(data)).join("\n")).toMatch(taxEffect);
  const test = { ...data, creditNoteNumber: "TEST_0A1B2C3D4E5" };
  expect((await linesOf(test)).join("\n")).not.toMatch(taxEffect);
});
