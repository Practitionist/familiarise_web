/**
 * A cancelled organisation invoice on the GST register, on real Postgres: it stays in the month it was issued, and the
 * credit note that cancels it takes its tax back in the month of the note.
 */
import { expect, it, vi } from "vitest";

const stored = vi.hoisted(() => new Map<string, string>());
vi.mock("../../../lib/storage/private-finance-object", () => ({
  uploadPrivateFinanceObject: async (o: {
    storagePath: string;
    body: Buffer;
  }) => {
    stored.set(o.storagePath, o.body.toString("utf8"));
  },
}));

import "./harness-overage-door";
import { addressedOrg, bill } from "./harness-member-charge";
import { voidIt } from "./harness-invoice-credit";
import { runGstOutwardRegisterExport } from "../../../jobs/compliance/gst-outward-register-export";
import prisma from "../../../lib/prisma";
import { runAsRegisteredPlatform } from "../../fixtures/gst-registered";
import { seedOrgChargedSeat } from "../booking/harness-overage";

runAsRegisteredPlatform();

const GST = 180_000;
const noonOn = (period: string) => new Date(`${period}-10T06:00:00Z`);

/** An invoice of ₹10,000.00 and ₹1,800.00 GST issued in `issued` and cancelled in `voided`. */
async function cancelled(
  mode: "REBILL" | "FORGIVE",
  issued: string,
  voided: string,
) {
  const seat = await seedOrgChargedSeat("LICENSE", {
    beforeCharge: (s) => addressedOrg(s),
  });
  const invoiceId = (await bill(seat)).invoiceId!;
  await voidIt(seat, invoiceId, mode);
  await prisma.organizationInvoice.update({
    where: { id: invoiceId },
    data: { issuedAt: noonOn(issued) },
  });
  await prisma.creditNote.updateMany({
    where: { invoiceId },
    data: { issuedAt: noonOn(voided) },
  });
  return seat;
}

/** The month's GST by document type, credit notes as money taken back. */
async function gstOf(period: string) {
  const { storagePath } = await runGstOutwardRegisterExport({
    limit: 1,
    period,
  });
  const [header, ...lines] = stored.get(storagePath)!.trim().split(/\r?\n/);
  const columns = header!.split(",");
  const tax = ["cgst_paise", "sgst_paise", "igst_paise"].map((c) =>
    columns.indexOf(c),
  );
  const net = { invoices: 0, notes: 0 };
  for (const cells of lines.map((line) => line.split(","))) {
    const paise = tax.reduce((sum, at) => sum + Math.abs(Number(cells[at])), 0);
    if (cells[0] === "INVOICE") net.invoices += paise;
    else net.notes -= paise;
  }
  return net;
}

// Months no other suite writes to.
it("an invoice cancelled in its own month is on the register with its credit note, and the new one is taxed once", async () => {
  const month = "2018-05";
  const seat = await cancelled("REBILL", month, month);
  const again = (await bill(seat)).invoiceId!;
  await prisma.organizationInvoice.update({
    where: { id: again },
    data: { issuedAt: noonOn(month) },
  });

  expect(await gstOf(month)).toEqual({ invoices: 2 * GST, notes: -GST });
});

it("an invoice cancelled in a later month stays in its own month, and the tax comes back in the later one", async () => {
  await cancelled("FORGIVE", "2018-07", "2018-08");

  expect(await gstOf("2018-07")).toEqual({ invoices: GST, notes: 0 });
  expect(await gstOf("2018-08")).toEqual({ invoices: 0, notes: -GST });
});
