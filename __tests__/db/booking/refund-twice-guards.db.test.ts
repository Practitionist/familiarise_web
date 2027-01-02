/**
 * What keeps money from going back twice, on real Postgres: the refund writer refuses while the bank decides a
 * dispute, also one raised while it runs; a gateway refund of more than is left is booked only for what is left and
 * reported once; and the ledger takes no unbalanced or edited entry, whoever writes it.
 */
import {
  gateway,
  handPaidRefundSuite,
  paidDaysAgo,
  PRICE,
} from "./harness-hand-paid-refund";
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { handleRefundCreated } from "../../../app/api/webhooks/utils";
import { postLedgerTxn } from "../../../lib/payments/ledger/post";
import { refundPayment } from "../../../lib/payments/operations/refund";
import prisma from "../../../lib/prisma";
import * as systemEvents from "../../../lib/enterprise/system-events";
import { handleDigitalProductPurchaseSuccess } from "../../../lib/payments/webhooks/digital-product-purchase";
import { seedUser } from "../seed";

handPaidRefundSuite();

const dispute = (paymentId: string) =>
  prisma.dispute.create({
    data: {
      paymentId,
      disputeId: `disp_${randomUUID()}`,
      amountPaise: BigInt(PRICE),
      reason: "goods_not_received",
      status: "NEEDS_RESPONSE",
      paymentGateway: "RAZORPAY",
    },
  });
const refundsOf = (paymentId: string) =>
  prisma.refund.findMany({
    where: { paymentId },
    select: { amountPaise: true, status: true },
  });

describe("the refund writer during a live dispute", () => {
  it("refuses, and asks the gateway for nothing", async () => {
    const { paymentId } = await paidDaysAgo(10);
    await dispute(paymentId);
    await expect(
      refundPayment({ paymentId, reason: "asked for it" }),
    ).rejects.toMatchObject({ code: "REFUND_BLOCKED_BY_DISPUTE" });
    expect(gateway.sent).toEqual([]);
    expect(await refundsOf(paymentId)).toEqual([]);
  });

  it("refuses one raised after it first looked", async () => {
    const { paymentId } = await paidDaysAgo(10);
    await expect(
      refundPayment({
        paymentId,
        reason: "asked for it",
        assertInTx: async () => void (await dispute(paymentId)),
      }),
    ).rejects.toMatchObject({ code: "REFUND_BLOCKED_BY_DISPUTE" });
    expect(gateway.sent).toEqual([]);
    expect(await refundsOf(paymentId)).toEqual([]);
  });
});

describe("a refund made at the gateway for more than is left", () => {
  const arrives = (
    seat: { gatewayPaymentId: string },
    refundId: string,
    amount: number,
  ) =>
    handleRefundCreated(
      refundId,
      seat.gatewayPaymentId,
      amount,
      "INR",
      "processed",
      seat.gatewayPaymentId,
    );
  const reported = (refundId: string) =>
    prisma.systemEvent.findMany({
      where: { correlationId: { contains: refundId } },
      select: { message: true },
    });

  it("is booked for what is left, and the rest is reported once", async () => {
    const seat = await paidDaysAgo(10);
    await refundPayment({
      paymentId: seat.paymentId,
      amountPaise: 300_000,
      reason: "three sessions",
    });
    const refundId = `rfnd_${randomUUID()}`;
    await arrives(seat, refundId, 250_000);
    await arrives(seat, refundId, 250_000);
    expect(
      (await refundsOf(seat.paymentId))
        .map((r) => Number(r.amountPaise))
        .sort((a, b) => a - b),
    ).toEqual([100_000, 300_000]);
    expect(await reported(refundId)).toEqual([
      { message: expect.stringContaining("₹1,500.00 more than was left") },
    ]);
  });

  it("is not booked while its warning can’t be written, so the next delivery does both", async () => {
    const seat = await paidDaysAgo(10);
    await refundPayment({
      paymentId: seat.paymentId,
      amountPaise: 300_000,
      reason: "three sessions",
    });
    const refundId = `rfnd_${randomUUID()}`;
    const write = vi
      .spyOn(systemEvents, "recordSystemEvent")
      .mockRejectedValueOnce(new Error("the database went away"));
    await expect(arrives(seat, refundId, 250_000)).rejects.toThrow();
    write.mockRestore();
    expect(await refundsOf(seat.paymentId)).toHaveLength(1);
    await arrives(seat, refundId, 250_000);
    expect(await refundsOf(seat.paymentId)).toHaveLength(2);
    expect(await reported(refundId)).toHaveLength(1);
  });

  it("is not booked at all when nothing is left, and its event is done", async () => {
    const seat = await paidDaysAgo(10);
    await refundPayment({ paymentId: seat.paymentId, reason: "all of it" });
    const refundId = `rfnd_${randomUUID()}`;
    await arrives(seat, refundId, 50_000);
    await arrives(seat, refundId, 50_000);
    expect(await refundsOf(seat.paymentId)).toHaveLength(1);
    expect(await reported(refundId)).toHaveLength(1);
  });
});

it("two overlapping deliveries of a product payment with no purchase send it back once and park nothing", async () => {
  const buyer = await seedUser("USER");
  const orderId = `order_${randomUUID()}`;
  const gatewayPaymentId = `pay_${randomUUID().replaceAll("-", "").slice(0, 14)}`;
  const deliver = () =>
    handleDigitalProductPurchaseSuccess(
      orderId,
      gatewayPaymentId,
      { type: "digital_product_purchase", userId: buyer.userId },
      49_900,
      "card",
      { kind: "signed_event", at: new Date() },
      "INR",
    );
  // The late delivery has looked, found no payment and is then held until the first one is done.
  let resume = () => {};
  const firstIsDone = new Promise<void>((done) => (resume = done));
  const held = vi.spyOn(prisma, "$transaction").mockImplementationOnce((async (
    run: never,
  ) => {
    await firstIsDone;
    return prisma.$transaction(run);
  }) as never);
  const late = deliver();
  await vi.waitFor(() => expect(held).toHaveBeenCalled());
  await deliver();
  resume();
  await late;
  held.mockRestore();

  const payment = await prisma.payment.findUniqueOrThrow({
    where: { paymentIntent: orderId },
  });
  expect(await refundsOf(payment.id)).toMatchObject([
    { amountPaise: 49_900, status: "SUCCEEDED" },
  ]);
  expect(gateway.sent).toHaveLength(1);
  expect(
    await prisma.parkedCapture.count({ where: { gatewayPaymentId } }),
  ).toBe(0);
  expect(
    await prisma.ledgerTransaction.count({
      where: { idempotencyKey: `unapplied:${gatewayPaymentId}` },
    }),
  ).toBe(0);
});

describe("the ledger's own guards", () => {
  const key = () => `dbtier-guard:${randomUUID()}`;
  const booked = async () => {
    const idempotencyKey = key();
    await postLedgerTxn(prisma, {
      idempotencyKey,
      kind: "REFUND",
      postings: [
        {
          account: { kind: "PLATFORM_FEE" },
          direction: "DEBIT",
          amountPaise: 100,
        },
        { account: { kind: "CASH" }, direction: "CREDIT", amountPaise: 100 },
      ],
    });
    return prisma.ledgerTransaction.findUniqueOrThrow({
      where: { idempotencyKey },
      select: { id: true, entries: { select: { id: true, accountId: true } } },
    });
  };

  it("refuse a transaction whose sides differ, at commit", async () => {
    const { entries } = await booked();
    const idempotencyKey = key();
    await expect(
      prisma.ledgerTransaction.create({
        data: {
          idempotencyKey,
          kind: "REFUND",
          entries: {
            create: [
              {
                accountId: entries[0].accountId,
                direction: "DEBIT",
                amountPaise: BigInt(100),
              },
              {
                accountId: entries[1].accountId,
                direction: "CREDIT",
                amountPaise: BigInt(99),
              },
            ],
          },
        },
      }),
    ).rejects.toThrow(/unbalanced by 1 paise/);
    expect(
      await prisma.ledgerTransaction.count({ where: { idempotencyKey } }),
    ).toBe(0);
  });

  it("refuse an edit and a delete of what is booked", async () => {
    const { id, entries } = await booked();
    const entry = { id: entries[0].id };
    await expect(
      prisma.ledgerEntry.updateMany({
        where: entry,
        data: { amountPaise: BigInt(1) },
      }),
    ).rejects.toThrow(/immutable/);
    await expect(
      prisma.ledgerEntry.deleteMany({ where: entry }),
    ).rejects.toThrow(/immutable/);
    await expect(
      prisma.ledgerTransaction.deleteMany({ where: { id } }),
    ).rejects.toThrow(/immutable/);
  });
});
