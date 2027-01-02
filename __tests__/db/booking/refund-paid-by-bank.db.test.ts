/**
 * A refund Razorpay can't send reaches a person, on real Postgres: a payment past six months is tried once as an
 * instant refund and then given up on, any other refusal keeps its three tries. The person pays the payer's own
 * account or UPI by bank and records the reference, once, and never while a refund is still on its way.
 */
import {
  gateway,
  handPaidRefundSuite,
  LOW_BALANCE,
  paidDaysAgo,
  PRICE,
  TOO_OLD,
} from "./harness-hand-paid-refund";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it } from "vitest";
import prisma from "../../../lib/prisma";
import { stuckAutoRefundDescription } from "../../../lib/payments/webhooks/auto-refund-marker";
import { POST } from "../../../app/api/admin/refunds/by-bank/route";
import { readRefundNeedsHuman } from "../../../lib/backoffice/needs-human";
import { handleRefundCreated } from "../../../app/api/webhooks/utils";
import { refundBookingPayment } from "../../../lib/payments/operations/booking-refund";
import { largeActionAmountPaise } from "../../../lib/backoffice/large-action-digest";
import { handleDigitalProductPurchaseSuccess } from "../../../lib/payments/webhooks/digital-product-purchase";
import { seedUser } from "../seed";
import {
  driveRefundOwed,
  markerFromRow,
  REFUND_OWED_SELECT,
  stampRefundOwed,
} from "../../../lib/payments/operations/refund-owed";
import { reconcilePendingRefunds } from "../../../scripts/refunds/reconcile-pending-refunds";
import { linesOf } from "../enterprise/harness-receipt-disputes";

handPaidRefundSuite();

const OWED = 100_000;
const utr = () =>
  `UTR${randomUUID().replaceAll("-", "").slice(0, 12)}`.toUpperCase();

/** A payment made `days` ago that owes ₹1,000.00 of its price back. */
async function owing(days: number) {
  const seat = await paidDaysAgo(days);
  await prisma.$transaction((tx) =>
    stampRefundOwed(tx, {
      paymentId: seat.paymentId,
      amountPaise: OWED,
      key: `seat-leave:${randomUUID()}`,
      reason: "the learner left the class",
    }),
  );
  return seat;
}
const markerOf = (paymentId: string) =>
  prisma.payment.findUniqueOrThrow({
    where: { id: paymentId },
    select: { ...REFUND_OWED_SELECT, refundOwedNextAt: true },
  });
const drive = async (paymentId: string) => {
  const marker = markerFromRow(await markerOf(paymentId));
  return marker && driveRefundOwed(marker);
};
const listed = async (paymentId: string) =>
  (await readRefundNeedsHuman()).filter((i) => i.paymentId === paymentId);

const send = async (
  paymentId: string,
  bankReference = utr(),
  over: Record<string, unknown> = {},
) => {
  const res = await POST(
    new NextRequest("https://x.test/api/admin/refunds/by-bank", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        paymentId,
        amountPaise: OWED,
        bankReference,
        sentOn: "2026-12-01",
        payerAsked: true,
        reason: "Paid to the UPI ID they gave us",
        ...over,
      }),
    }),
    { params: Promise.resolve({}) },
  );
  return { status: res.status, body: await res.json() };
};

describe("a payment older than six months", () => {
  it("is tried once, as an instant refund, and a refusal goes to a person at once", async () => {
    const { paymentId } = await owing(200);
    gateway.answer = { refuses: TOO_OLD };

    expect(await drive(paymentId)).toMatchObject({
      kind: "failed",
      stuck: true,
      permanent: true,
    });
    expect(gateway.sent).toEqual([
      { key: expect.any(String), speed: "optimum", amount: OWED },
    ]);
    expect(await markerOf(paymentId)).toMatchObject({
      refundOwedAttempts: 3,
      refundOwedNextAt: null,
    });
    const [item] = await listed(paymentId);
    expect(item.message).toMatch(
      /is owed a refund of ₹1,000\.00 on .+ that Razorpay can’t send, because the payment is over six months old\. Ask them for a bank account or UPI ID in their own name, pay it within 5 working days, then press I sent it\./,
    );
    expect(item).toMatchObject({
      byBank: { paymentId, amountPaise: OWED, name: expect.any(String) },
    });
  });

  it("that takes an instant refund is refunded like any other", async () => {
    const { paymentId } = await owing(200);
    expect(await drive(paymentId)).toMatchObject({ kind: "refunded" });
    expect(gateway.sent.map((s) => s.speed)).toEqual(["optimum"]);
    expect((await markerOf(paymentId)).refundOwedKey).toBeNull();
    expect(await listed(paymentId)).toEqual([]);
  });

  it("whose instant refund is taken and fails later goes to a person too", async () => {
    const { paymentId } = await owing(200);
    gateway.answer = { status: "pending" };
    await drive(paymentId);
    for (const refund of gateway.refunds.values()) refund.status = "failed";
    await prisma.refund.updateMany({
      where: { paymentId },
      data: { createdAt: new Date(Date.now() - 2 * 3_600_000) },
    });
    await reconcilePendingRefunds();
    expect(await markerOf(paymentId)).toMatchObject({ refundOwedAttempts: 3 });
    expect(await listed(paymentId)).toHaveLength(1);
  });

  it("whose instant refund was taken but never answered, and then failed, is done with at once", async () => {
    const { paymentId, gatewayPaymentId } = await owing(200);
    gateway.answer = { status: "pending", lost: true };
    await drive(paymentId);
    const [[refundId]] = gateway.refunds.entries();
    const { id } = await prisma.refund.findFirstOrThrow({
      where: { paymentId, status: "PENDING" },
    });
    await handleRefundCreated(
      refundId,
      gatewayPaymentId,
      OWED,
      "INR",
      "failed",
      gatewayPaymentId,
      { reservationId: id },
    );
    expect(await markerOf(paymentId)).toMatchObject({ refundOwedAttempts: 3 });
  });

  it("keeps its tries when a later one can work, as with too little in our balance", async () => {
    const { paymentId } = await owing(200);
    gateway.answer = { refuses: LOW_BALANCE };
    expect(await drive(paymentId)).toMatchObject({ stuck: false });
    expect(await markerOf(paymentId)).toMatchObject({ refundOwedAttempts: 1 });
  });
});

it("a younger payment is refunded at normal speed and keeps its three tries", async () => {
  const { paymentId } = await owing(170);
  gateway.answer = { refuses: LOW_BALANCE };
  for (const attempts of [1, 2, 3]) {
    expect(await drive(paymentId)).toMatchObject({ stuck: attempts === 3 });
  }
  expect(gateway.sent.map((s) => s.speed)).toEqual([
    "normal",
    "normal",
    "normal",
  ]);
  expect((await listed(paymentId))[0]).toMatchObject({
    message: expect.stringContaining("failed 3 times"),
    byBank: { amountPaise: OWED },
  });
});

/** What the payer was told of a refund that failed: the amounts in the email. */
const toldOfFailure = async (userId: string) =>
  (
    await prisma.emailOutbox.findMany({
      where: { deliveryUserId: userId, emailType: "REFUND_FAILED" },
      orderBy: { createdAt: "asc" },
      select: { htmlBody: true },
    })
  ).map((e) => /₹[\d,.]+\d/.exec(e.htmlBody ?? "")?.[0]);

describe("a refund nobody owed before it failed", () => {
  const byHand = (paymentId: string, amountPaise: number) =>
    refundBookingPayment({
      paymentId,
      amountPaise,
      reason: "admin refund: the recording was missing",
      initiatedByUserId: null,
      dedupeKey: `admin-refund:${randomUUID()}`,
      settlesOwedByHand: true,
      keepSeatIfPartial: true,
    });
  const failAtGateway = async (paymentId: string) => {
    for (const refund of gateway.refunds.values()) {
      if (refund.status === "pending") refund.status = "failed";
    }
    await prisma.refund.updateMany({
      where: { paymentId, status: "PENDING" },
      data: { createdAt: new Date(Date.now() - 2 * 3_600_000) },
    });
  };

  it("is owed from the moment the payer is told, and is paid by bank once, with the seat kept", async () => {
    const { paymentId, userId } = await paidDaysAgo(20);
    gateway.answer = { status: "pending" };
    await byHand(paymentId, OWED);
    await failAtGateway(paymentId);
    await reconcilePendingRefunds();
    await reconcilePendingRefunds();
    expect(await toldOfFailure(userId)).toEqual(["₹1,000.00"]);
    const [item] = await listed(paymentId);
    expect(item).toMatchObject({ byBank: { amountPaise: OWED } });
    expect(item.message).toContain("that Razorpay did not send");

    expect((await send(paymentId)).status).toBe(200);
    expect(await send(paymentId)).toMatchObject({
      status: 409,
      body: { code: "NOTHING_TO_SEND" },
    });
    await reconcilePendingRefunds();
    expect(await listed(paymentId)).toEqual([]);
    expect(await toldOfFailure(userId)).toHaveLength(1);
    expect(
      await prisma.appointmentParticipant.findFirstOrThrow({
        where: { paymentId },
        select: { status: true },
      }),
    ).not.toMatchObject({ status: "REFUNDED" });
  });

  it("is owed no more once the gateway sent it after all, and a second payment by bank is reported", async () => {
    for (const byBankFirst of [false, true]) {
      const { paymentId, gatewayPaymentId } = await paidDaysAgo(20);
      gateway.answer = { status: "pending" };
      await byHand(paymentId, OWED);
      await failAtGateway(paymentId);
      await reconcilePendingRefunds();
      if (byBankFirst) expect((await send(paymentId)).status).toBe(200);
      const failed = await prisma.refund.findFirstOrThrow({
        where: { paymentId, status: "FAILED" },
      });
      await handleRefundCreated(
        failed.refundId,
        gatewayPaymentId,
        OWED,
        "INR",
        "processed",
        gatewayPaymentId,
      );
      expect((await markerOf(paymentId)).refundOwedKey).toBeNull();
      expect(await listed(paymentId)).toEqual([]);
      expect(
        await prisma.systemEvent.count({
          where: { message: { contains: `Refund ${failed.id} on payment` } },
        }),
      ).toBe(byBankFirst ? 1 : 0);
    }
  });

  const leaves = (paymentId: string, amountPaise: number) =>
    refundBookingPayment({
      paymentId,
      amountPaise,
      reason: "the learner left the class",
      initiatedByUserId: null,
      dedupeKey: `seat-leave:${randomUUID()}`,
      keepSeat: true,
    });

  it("is part of what a later leave gave back, and is not owed beside it", async () => {
    const { paymentId, userId } = await paidDaysAgo(20);
    gateway.answer = { refuses: LOW_BALANCE };
    await expect(byHand(paymentId, OWED)).rejects.toThrow();
    gateway.answer = { status: "processed" };
    await leaves(paymentId, 300_000);
    await reconcilePendingRefunds();
    expect(await toldOfFailure(userId)).toEqual([]);
    expect((await markerOf(paymentId)).refundOwedKey).toBeNull();
  });

  it("is still owed when that leave counted it as sent", async () => {
    const { paymentId, userId } = await paidDaysAgo(20);
    gateway.answer = { status: "pending" };
    await byHand(paymentId, OWED);
    gateway.answer = { status: "processed" };
    await leaves(paymentId, 200_000);
    await failAtGateway(paymentId);
    await reconcilePendingRefunds();
    expect(await toldOfFailure(userId)).toEqual(["₹1,000.00"]);
  });

  it("is never more than the payment has left", async () => {
    const { paymentId, userId } = await paidDaysAgo(20);
    gateway.answer = { refuses: LOW_BALANCE };
    await expect(byHand(paymentId, 300_000)).rejects.toThrow();
    await prisma.dispute.create({
      data: {
        paymentId,
        disputeId: `disp_${randomUUID()}`,
        amountPaise: BigInt(PRICE),
        deductedAmountPaise: BigInt(PRICE - 50_000),
        reason: "goods_not_received",
        status: "LOST",
        decidedAt: new Date(),
        paymentGateway: "RAZORPAY",
      },
    });
    await reconcilePendingRefunds();
    expect(await toldOfFailure(userId)).toEqual(["₹500.00"]);
    expect((await listed(paymentId))[0]).toMatchObject({
      byBank: { amountPaise: 50_000 },
    });
  });

  it("is not owed, and not told, once the person sent it again", async () => {
    const { paymentId, userId } = await paidDaysAgo(20);
    gateway.answer = { refuses: LOW_BALANCE };
    await expect(byHand(paymentId, OWED)).rejects.toThrow();
    gateway.answer = { status: "processed" };
    await byHand(paymentId, OWED);
    await reconcilePendingRefunds();
    expect(await toldOfFailure(userId)).toEqual([]);
    expect((await markerOf(paymentId)).refundOwedKey).toBeNull();
  });

  it("of a payment that bought nothing waits for the job’s own tries, and is then paid by bank in full", async () => {
    const { userId } = await seedUser("USER");
    const orderId = `order_${randomUUID()}`;
    gateway.answer = { refuses: LOW_BALANCE };
    await handleDigitalProductPurchaseSuccess(
      orderId,
      `pay_${randomUUID().replaceAll("-", "").slice(0, 14)}`,
      { type: "digital_product_purchase", userId },
      600_000,
      "card",
      { kind: "signed_event", at: new Date() },
      "INR",
    );
    const { id, description } = await prisma.payment.findUniqueOrThrow({
      where: { paymentIntent: orderId },
    });
    await reconcilePendingRefunds();
    expect(await toldOfFailure(userId)).toEqual([]);

    await prisma.payment.update({
      where: { id },
      data: { description: stuckAutoRefundDescription(description ?? "") },
    });
    await reconcilePendingRefunds();
    expect(await toldOfFailure(userId)).toEqual(["₹6,000.00"]);
    const reference = utr();
    expect(
      (await send(id, reference, { amountPaise: 600_000, confirm: "REFUND" }))
        .body,
    ).toMatchObject({ status: "recorded" });
    const { id: refundRowId } = await prisma.refund.findUniqueOrThrow({
      where: { refundId: `bank_${reference}` },
    });
    expect(await linesOf(`refund:${refundRowId}`)).toMatchObject({
      "CREDIT CASH": 600_000,
      "DEBIT UNAPPLIED_RECEIPTS": 600_000,
    });
    // Above ₹5,000, so the admins' daily list names it like any other refund.
    const row = await prisma.opsActionLog.findFirstOrThrow({
      where: { action: "refund.sentByBank", targetId: id },
    });
    expect(largeActionAmountPaise(row)).toBe(600_000);
  });

  it("waits while the payment owes another refund, and is then owed for what that did not cover", async () => {
    const { paymentId, userId } = await owing(20);
    gateway.answer = { status: "pending" };
    await byHand(paymentId, 160_000);
    await failAtGateway(paymentId);
    await reconcilePendingRefunds();
    // The ₹1,000.00 it stood in for is owed again and tried again; the rest waits for that.
    expect(await markerOf(paymentId)).toMatchObject({ refundOwedPaise: OWED });
    expect(await toldOfFailure(userId)).toEqual([]);

    gateway.answer = { status: "processed" };
    expect(await drive(paymentId)).toMatchObject({ kind: "refunded" });
    await reconcilePendingRefunds();
    expect(await toldOfFailure(userId)).toEqual(["₹600.00"]);
    expect((await listed(paymentId))[0]).toMatchObject({
      byBank: { amountPaise: 60_000 },
    });
  });
});

describe("the person who pays it by bank", () => {
  let paymentId: string;
  let userId: string;
  beforeEach(async () => {
    ({ paymentId, userId } = await owing(200));
    gateway.answer = { refuses: TOO_OLD };
    await drive(paymentId);
  });

  it("records it once: the money leaves our bank account, the debt ends, and the payer is told where it went", async () => {
    const reference = utr();
    expect(await send(paymentId, reference.toLowerCase())).toMatchObject({
      status: 200,
      body: { status: "recorded", amountPaise: OWED },
    });
    const refund = await prisma.refund.findUniqueOrThrow({
      where: { refundId: `bank_${reference}` },
    });
    expect(refund).toMatchObject({
      paymentId,
      status: "SUCCEEDED",
      cascadedAt: expect.any(Date),
    });
    const lines = await linesOf(`refund:${refund.id}`);
    expect(lines).toMatchObject({ "CREDIT CASH": OWED });
    expect(lines).not.toHaveProperty("CREDIT GATEWAY_CLEARING");
    expect((await markerOf(paymentId)).refundOwedKey).toBeNull();
    expect(await listed(paymentId)).toEqual([]);

    const bells = await prisma.notificationOutbox.findMany({
      where: { recipients: { has: userId }, workflowId: "refund-processed" },
    });
    expect(bells).toHaveLength(1);
    expect(bells[0].payload).toMatchObject({
      note: expect.stringContaining("the account or UPI ID you gave us"),
    });
    const emails = await prisma.emailOutbox.findMany({
      where: { deliveryUserId: userId, emailType: "REFUND_PROCESSED" },
    });
    expect(emails).toHaveLength(1);
    expect(emails[0].htmlBody).toContain("the account or UPI ID you gave us");
    expect(emails[0].htmlBody).toContain(reference);

    // The same reference again changes nothing, and it can't stand for another payment.
    expect((await send(paymentId, reference)).body.status).toBe("replayed");
    expect(await send((await owing(200)).paymentId, reference)).toMatchObject({
      status: 409,
      body: { code: "REFERENCE_REUSED" },
    });
    expect(await send(paymentId)).toMatchObject({
      status: 409,
      body: { code: "NOTHING_TO_SEND" },
    });
    expect(
      await prisma.refund.count({
        where: { paymentId, status: "SUCCEEDED" },
      }),
    ).toBe(1);
  });

  it("is refused while any refund of the payment is still on its way", async () => {
    await prisma.refund.create({
      data: {
        paymentId,
        amountPaise: BigInt(50_000),
        status: "PENDING",
        refundId: `rfnd_dbtier_${randomUUID()}`,
        paymentGateway: "RAZORPAY",
      },
    });
    expect(await send(paymentId)).toMatchObject({
      status: 409,
      body: { code: "REFUND_STILL_PENDING" },
    });
    expect((await listed(paymentId))[0]).toMatchObject({ byBank: null });
  });

  it.each([
    ["another amount than is owed", { amountPaise: OWED - 1 }, 409],
    ["nobody who asked for it", { payerAsked: undefined }, 400],
    ["account details beside the reference", { accountNumber: "1234" }, 400],
  ])("is refused with %s", async (_case, over, status) => {
    expect((await send(paymentId, utr(), over)).status).toBe(status);
    expect((await markerOf(paymentId)).refundOwedKey).not.toBeNull();
  });

  it("tells the payer nothing more of the refusal once the bank transfer is recorded", async () => {
    expect((await send(paymentId)).status).toBe(200);
    await reconcilePendingRefunds();
    expect(await toldOfFailure(userId)).toEqual([]);
  });

  it("waits for the amount the bank took on a lost dispute", async () => {
    await prisma.dispute.create({
      data: {
        paymentId,
        disputeId: `disp_${randomUUID()}`,
        amountPaise: BigInt(50_000),
        reason: "goods_not_received",
        status: "LOST",
        decidedAt: new Date(),
        paymentGateway: "RAZORPAY",
      },
    });
    const [item] = await listed(paymentId);
    expect(item).toMatchObject({ byBank: null });
    expect(item.message).toContain("how much the bank took");
    expect(await send(paymentId)).toMatchObject({
      status: 409,
      body: { code: "DISPUTE_AWAITS_FIGURE" },
    });
  });

  it("tells the payer first, in plain words, what will happen", async () => {
    await reconcilePendingRefunds();
    await reconcilePendingRefunds();
    const where = { recipients: { has: userId }, workflowId: "refund-failed" };
    expect(await prisma.notificationOutbox.count({ where })).toBe(1);
    const emails = await prisma.emailOutbox.findMany({
      where: { deliveryUserId: userId, emailType: "REFUND_FAILED" },
    });
    expect(emails).toHaveLength(1);
    expect(emails[0].htmlBody).toContain(
      "bank account or UPI ID in your own name",
    );
  });
});

it("one still being tried by Razorpay can't be paid by bank", async () => {
  const { paymentId } = await owing(20);
  gateway.answer = { refuses: LOW_BALANCE };
  await drive(paymentId);
  expect(await send(paymentId)).toMatchObject({
    status: 409,
    body: { code: "RAZORPAY_STILL_TRYING" },
  });
  expect(PRICE).toBeGreaterThan(OWED);
});
