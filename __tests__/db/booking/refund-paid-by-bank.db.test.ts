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
import { POST } from "../../../app/api/admin/refunds/by-bank/route";
import { readRefundNeedsHuman } from "../../../lib/backoffice/needs-human";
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
