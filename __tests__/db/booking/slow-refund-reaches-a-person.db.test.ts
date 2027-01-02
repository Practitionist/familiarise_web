/**
 * A refund Razorpay has not finished after 7 working days, or whose status we don't know, is one item for a person
 * with what a ticket needs, on real Postgres. The job says so once, not on every run.
 */
import {
  gateway,
  handPaidRefundSuite,
  paidDaysAgo,
} from "./harness-hand-paid-refund";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import prisma from "../../../lib/prisma";
import { readRefundNeedsHuman } from "../../../lib/backoffice/needs-human";
import { readNeedsAttention } from "../../../lib/backoffice/needs-attention";
import { refundPayment } from "../../../lib/payments/operations/refund";
import { workingDaysBefore } from "../../../lib/time/working-days";
import { reconcilePendingRefunds } from "../../../scripts/refunds/reconcile-pending-refunds";

handPaidRefundSuite();

const HOUR_MS = 3_600_000;

/** A ₹500.00 refund Razorpay took at `createdAt` and says is `status`. */
async function onItsWay(createdAt: Date, status: string) {
  const seat = await paidDaysAgo(30);
  const refundId = `rfnd_${randomUUID().replaceAll("-", "").slice(0, 14)}`;
  gateway.refunds.set(refundId, { amount: 50_000, status });
  await prisma.refund.create({
    data: {
      paymentId: seat.paymentId,
      amountPaise: BigInt(50_000),
      status: "PENDING",
      refundId,
      paymentGateway: "RAZORPAY",
      createdAt,
    },
  });
  return { ...seat, refundId };
}
const listed = async (paymentId: string) =>
  (await readRefundNeedsHuman()).filter((i) => i.paymentId === paymentId);
const findings = () =>
  prisma.systemEvent.count({
    where: {
      correlationId: { startsWith: "standing:reconcile-pending-refunds:slow" },
    },
  });

describe("a refund still pending", () => {
  const sevenDaysAgo = workingDaysBefore(new Date(), 7);

  it("is listed after 7 working days, with what the ticket needs, and reported once", async () => {
    const refund = await onItsWay(
      new Date(sevenDaysAgo.getTime() - HOUR_MS),
      "pending",
    );
    gateway.reference = { arn: "74332744007", rrn: "400712345678" };
    const before = await findings();
    await reconcilePendingRefunds();
    await reconcilePendingRefunds();
    expect(await findings()).toBe(before + 1);

    const [item] = await listed(refund.paymentId);
    expect(item.kind).toBe("slow-refund");
    expect(item.message).toContain("₹500.00");
    expect(item.message).toContain("Open a ticket with Razorpay");
    expect(item.message).toContain("Don’t pay it by bank");
    expect(item).toMatchObject({
      details: `Payment ${refund.gatewayPaymentId}, refund ${refund.refundId}, bank reference 74332744007`,
    });
    const queue = (await readNeedsAttention()).find(
      (q) => q.key === "slowRefunds",
    );
    expect(queue?.items?.rows.map((row) => row.id)).toContain(refund.refundId);
  });

  it("is not listed a moment before", async () => {
    const refund = await onItsWay(
      new Date(sevenDaysAgo.getTime() + HOUR_MS),
      "pending",
    );
    await reconcilePendingRefunds();
    expect(await listed(refund.paymentId)).toEqual([]);
  });
});

it("a status we don't know goes to a person at once, in Razorpay's own word, until the status is one we know", async () => {
  const refund = await onItsWay(new Date(Date.now() - 2 * HOUR_MS), "Reversed");
  await reconcilePendingRefunds();
  const [item] = await listed(refund.paymentId);
  expect(item.message).toContain("Razorpay calls it “reversed”");
  expect(
    await prisma.refund.findUniqueOrThrow({
      where: { refundId: refund.refundId },
      select: { status: true },
    }),
  ).toEqual({ status: "PENDING" });

  gateway.refunds.set(refund.refundId, { amount: 50_000, status: "pending" });
  await reconcilePendingRefunds();
  expect(await listed(refund.paymentId)).toEqual([]);
});

it("a refund Razorpay answers at once with a status we don’t know is listed from that answer", async () => {
  const { paymentId } = await paidDaysAgo(10);
  gateway.answer = { status: "reversed", reference: { arn: "74332744007" } };
  await refundPayment({ paymentId, amountPaise: 50_000, reason: "asked" });
  const [item] = await listed(paymentId);
  expect(item).toMatchObject({
    message: expect.stringContaining("Razorpay calls it “reversed”"),
    details: expect.stringContaining("bank reference 74332744007"),
  });
});
