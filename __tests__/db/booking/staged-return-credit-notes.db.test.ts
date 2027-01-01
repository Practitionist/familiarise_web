/**
 * A sale returned in stages on real Postgres: each credit note carries, on each
 * tax head, the tax due on everything returned so far less what the stored
 * notes already carried, so the notes sum to the invoice's to the paisa.
 */
import { afterAll, beforeAll, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import {
  futureAt,
  HOUR_MS,
  seedLearner,
  seedHost,
  seedOneToOne,
} from "./harness";
import {
  mintConsumerCreditNote,
  mintConsumerInvoice,
} from "../../../lib/payments/billing/consumer-invoice";
import { runOnRealMoney } from "../../fixtures/gst-registered";

runOnRealMoney();

const OLD_GSTIN = process.env.PLATFORM_GSTIN;
beforeAll(() => {
  process.env.PLATFORM_GSTIN = "06AAFCF1234Q1ZN";
});
afterAll(() => {
  if (OLD_GSTIN === undefined) delete process.env.PLATFORM_GSTIN;
  else process.env.PLATFORM_GSTIN = OLD_GSTIN;
});

/** A registered supply with no buyer state, charged `amount` with `taxAmount` of it GST. */
async function seedInvoicedSale(amount = 99_999, taxAmount = 15_254) {
  const host = await seedHost();
  const buyer = await seedLearner();
  const startsAt = futureAt(3, 10);
  const booking = await seedOneToOne(
    "consultation",
    host,
    buyer,
    { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    {
      status: "APPROVED",
      isTentative: false,
      payment: { status: "SUCCEEDED", expiresAt: null, amount },
    },
  );
  if (!booking.payment)
    throw new Error("the sale was seeded without a payment");
  const paymentId = booking.payment.id;
  await prisma.payment.update({
    where: { id: paymentId },
    data: { taxAmountPaise: BigInt(taxAmount), gstRegime: "REGISTERED" },
  });
  const { consumerInvoiceId } = await prisma.$transaction((tx) =>
    mintConsumerInvoice(tx, { paymentId }),
  );
  if (!consumerInvoiceId) throw new Error("the sale was not invoiced");
  return { paymentId, consumerInvoiceId };
}

/** One stage of the return: its cascaded refund row, then the note keyed on it. */
async function returnStage(paymentId: string, amountPaise: number) {
  const refund = await prisma.refund.create({
    data: {
      paymentId,
      amountPaise: BigInt(amountPaise),
      status: "SUCCEEDED",
      refundId: `rfnd_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      cascadedAt: new Date(),
    },
  });
  const minted = await prisma.$transaction((tx) =>
    mintConsumerCreditNote(tx, {
      paymentId,
      refundId: refund.id,
      amountPaise,
      reason: "Sessions returned",
    }),
  );
  return {
    refundId: refund.id,
    consumerCreditNoteId: minted.consumerCreditNoteId,
  };
}

const storedNotes = async (consumerInvoiceId: string) =>
  (
    await prisma.consumerCreditNote.findMany({
      where: { consumerInvoiceId },
      orderBy: { createdAt: "asc" },
    })
  ).map((note) => ({
    totalPaise: Number(note.totalPaise),
    taxableValuePaise: Number(note.taxableValuePaise),
    cgstPaise: Number(note.cgstPaise),
    sgstPaise: Number(note.sgstPaise),
    igstPaise: Number(note.igstPaise),
  }));

it("a return in three stages credits the invoice's taxable value and each tax head to the paisa", async () => {
  const sale = await seedInvoicedSale();
  const invoice = await prisma.consumerInvoice.findUniqueOrThrow({
    where: { id: sale.consumerInvoiceId },
  });
  expect(Number(invoice.totalPaise)).toBe(99_999);
  expect(Number(invoice.taxableValuePaise)).toBe(84_745);
  expect(Number(invoice.cgstPaise)).toBe(7_627);
  expect(Number(invoice.sgstPaise)).toBe(7_627);
  expect(Number(invoice.igstPaise)).toBe(0);

  await returnStage(sale.paymentId, 42_856);
  await returnStage(sale.paymentId, 42_856);
  const last = await returnStage(sale.paymentId, 14_287);

  const notes = await storedNotes(sale.consumerInvoiceId);
  expect(notes).toEqual([
    {
      totalPaise: 42_856,
      taxableValuePaise: 36_318,
      cgstPaise: 3_269,
      sgstPaise: 3_269,
      igstPaise: 0,
    },
    {
      totalPaise: 42_856,
      taxableValuePaise: 36_320,
      cgstPaise: 3_268,
      sgstPaise: 3_268,
      igstPaise: 0,
    },
    {
      totalPaise: 14_287,
      taxableValuePaise: 12_107,
      cgstPaise: 1_090,
      sgstPaise: 1_090,
      igstPaise: 0,
    },
  ]);
  expect(notes.reduce((sum, n) => sum + n.totalPaise, 0)).toBe(99_999);
  expect(notes.reduce((sum, n) => sum + n.taxableValuePaise, 0)).toBe(84_745);
  expect(notes.reduce((sum, n) => sum + n.cgstPaise, 0)).toBe(7_627);
  expect(notes.reduce((sum, n) => sum + n.sgstPaise, 0)).toBe(7_627);

  // A replay of the completing refund finds its note and stores nothing more.
  const replay = await prisma.$transaction((tx) =>
    mintConsumerCreditNote(tx, {
      paymentId: sale.paymentId,
      refundId: last.refundId,
      amountPaise: 14_287,
      reason: "Sessions returned",
    }),
  );
  expect(replay.consumerCreditNoteId).toBe(last.consumerCreditNoteId);
  expect(await storedNotes(sale.consumerInvoiceId)).toHaveLength(3);
});

it("₹11.80 with ₹1.80 of tax returned as 3.93, 3.93, 3.93 and 0.01 credits 0.60 of tax on each of the first three notes and none on the last", async () => {
  const sale = await seedInvoicedSale(1_180, 180);
  const invoice = await prisma.consumerInvoice.findUniqueOrThrow({
    where: { id: sale.consumerInvoiceId },
  });
  expect(Number(invoice.totalPaise)).toBe(1_180);
  expect(Number(invoice.cgstPaise)).toBe(90);
  expect(Number(invoice.sgstPaise)).toBe(90);

  for (const amountPaise of [393, 393, 393, 1]) {
    await returnStage(sale.paymentId, amountPaise);
  }

  const notes = await storedNotes(sale.consumerInvoiceId);
  expect(notes).toEqual([
    {
      totalPaise: 393,
      taxableValuePaise: 333,
      cgstPaise: 30,
      sgstPaise: 30,
      igstPaise: 0,
    },
    {
      totalPaise: 393,
      taxableValuePaise: 333,
      cgstPaise: 30,
      sgstPaise: 30,
      igstPaise: 0,
    },
    {
      totalPaise: 393,
      taxableValuePaise: 333,
      cgstPaise: 30,
      sgstPaise: 30,
      igstPaise: 0,
    },
    {
      totalPaise: 1,
      taxableValuePaise: 1,
      cgstPaise: 0,
      sgstPaise: 0,
      igstPaise: 0,
    },
  ]);
  expect(notes.reduce((sum, n) => sum + n.cgstPaise, 0)).toBe(90);
  expect(notes.reduce((sum, n) => sum + n.sgstPaise, 0)).toBe(90);
  expect(notes.reduce((sum, n) => sum + n.taxableValuePaise, 0)).toBe(1_000);
});
