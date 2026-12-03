/**
 * A sale returned in three stages on real Postgres: the credit notes are sized
 * from the notes already stored, and their taxable value and tax heads sum to
 * the invoice's to the paisa.
 */
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import {
  futureAt,
  HOUR_MS,
  seedConsultee,
  seedHost,
  seedOneToOne,
} from "./harness";
import {
  mintConsumerCreditNote,
  mintConsumerInvoice,
} from "../../../lib/payments/billing/consumer-invoice";

const OLD_GSTIN = process.env.PLATFORM_GSTIN;
beforeAll(() => {
  process.env.PLATFORM_GSTIN = "06AAFCF1234Q1ZN";
});
afterAll(() => {
  if (OLD_GSTIN === undefined) delete process.env.PLATFORM_GSTIN;
  else process.env.PLATFORM_GSTIN = OLD_GSTIN;
});

/** ₹999.99 charged, ₹152.54 of it GST, on a registered supply with no buyer state. */
async function seedInvoicedSale() {
  const host = await seedHost();
  const buyer = await seedConsultee();
  const startsAt = futureAt(3, 10);
  const booking = await seedOneToOne(
    "consultation",
    host,
    buyer,
    { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    {
      status: "APPROVED",
      isTentative: false,
      payment: { status: "SUCCEEDED", expiresAt: null, amount: 99_999 },
    },
  );
  if (!booking.payment)
    throw new Error("the sale was seeded without a payment");
  const paymentId = booking.payment.id;
  await prisma.payment.update({
    where: { id: paymentId },
    data: { taxAmount: BigInt(15_254), gstRegime: "REGISTERED" },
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
      taxableValuePaise: 36_319,
      cgstPaise: 3_268,
      sgstPaise: 3_269,
      igstPaise: 0,
    },
    {
      totalPaise: 42_856,
      taxableValuePaise: 36_319,
      cgstPaise: 3_268,
      sgstPaise: 3_269,
      igstPaise: 0,
    },
    {
      totalPaise: 14_287,
      taxableValuePaise: 12_107,
      cgstPaise: 1_091,
      sgstPaise: 1_089,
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
