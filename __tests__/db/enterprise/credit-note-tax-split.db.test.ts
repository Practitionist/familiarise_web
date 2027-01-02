/**
 * An organisation's credit note splits its GST as its invoice did, on real Postgres: an odd paisa of tax is SGST on
 * both, notes in stages never pass either head, and together they end on exactly the invoice's figures.
 */
import { expect, it } from "vitest";

import "./harness-overage-door";
import prisma from "../../../lib/prisma";
import {
  REGISTERED_TEST_GSTIN,
  runAsRegisteredPlatform,
} from "../../fixtures/gst-registered";
import { seedOrg } from "./harness-receipt-disputes";
import { credit, issue, voidIt } from "./harness-invoice-credit";
import { addressedOrg } from "./harness-member-charge";

runAsRegisteredPlatform();

/** ₹10.06 and ₹1.81 of GST inside one state: CGST ₹0.90, SGST ₹0.91. */
async function oddInvoice() {
  const { orgId } = await seedOrg("INVOICE");
  const seat = { orgId, userId: "", parentId: "" };
  await addressedOrg(seat);
  // The platform's own state, so the tax splits into CGST and SGST.
  await prisma.organizationTaxInfo.update({
    where: { organizationId: orgId },
    data: { gstStateCode: REGISTERED_TEST_GSTIN.slice(0, 2) },
  });
  const invoiceId = await issue(seat, { before: 1_006 });
  const { totalPaise, cgstPaise, sgstPaise } =
    await prisma.organizationInvoice.findUniqueOrThrow({
      where: { id: invoiceId },
    });
  expect([totalPaise, cgstPaise, sgstPaise].map(Number)).toEqual([
    1_187, 90, 91,
  ]);
  return { seat, invoiceId };
}

const heads = async (invoiceId: string) => {
  const notes = await prisma.creditNote.findMany({
    where: { invoiceId },
    select: { cgstPaise: true, sgstPaise: true },
  });
  return notes.map((n) => [Number(n.cgstPaise), Number(n.sgstPaise)]);
};

it("a note for the whole invoice carries its two heads to the paisa", async () => {
  const { invoiceId } = await oddInvoice();
  await credit(invoiceId, 1_187);
  expect(await heads(invoiceId)).toEqual([[90, 91]]);
});

it("notes in stages, the last one a void, never pass a head and add up to the invoice's", async () => {
  const { seat, invoiceId } = await oddInvoice();
  await credit(invoiceId, 393);
  await credit(invoiceId, 393);
  await voidIt(seat, invoiceId);

  const notes = await heads(invoiceId);
  expect(notes).toHaveLength(3);
  const sums = notes.reduce(
    ([cgst, sgst], [c, s]) => {
      const next = [cgst + c, sgst + s];
      expect(next[0]).toBeLessThanOrEqual(90);
      expect(next[1]).toBeLessThanOrEqual(91);
      return next;
    },
    [0, 0],
  );
  expect(sums).toEqual([90, 91]);
});
