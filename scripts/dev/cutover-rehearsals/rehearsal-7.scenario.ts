/**
 * Rehearsal 7 on a migration-built database: one booking from capture to a full refund, and one payout
 * from batch to a settled bank transfer, each through the real services with only the vendors stubbed
 * (the gateway's refund call and RazorpayX). After each, the double-entry ledger is read back.
 *
 * Not a test file by name: scripts/dev/cutover-rehearsals/07-money-path.sh runs it with the
 * `vitest.config.mts` beside it, which extends the database tier's, so that tier's guard still applies.
 */
import { describe, expect, it, vi } from "vitest";
import "../../../__tests__/db/booking/harness-cancel-route.vt";
import { newId } from "../../../lib/ids/new-id";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import { shownCancelBody } from "../../../__tests__/db/booking/harness-cancel-quote";
import { sessionUser } from "../../../__tests__/db/booking/harness-session.vt";
import {
  futureAt,
  HOUR_MS,
  seedConsultee,
  seedHost,
  seedOneToOne,
} from "../../../__tests__/db/booking/harness";

// The refund front door is stubbed in the tier's setup; this run needs the real one.
vi.mock("../../../lib/payments/operations/booking-refund", () =>
  vi.importActual("../../../lib/payments/operations/booking-refund"),
);
// The gateway's refund call is the only vendor edge of the refund path.
const gatewayRefund = vi.fn(async (p: { amount: number }) => ({
  refundId: `rfnd_rehearsal_${newId()}`,
  amount: p.amount,
  currency: "INR",
  status: "SUCCEEDED",
}));
vi.mock("../../../lib/payments/index", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/payments/index")>(
    "../../../lib/payments/index",
  )),
  createRefund: (p: { amount: number }) => gatewayRefund(p),
}));
// The booking lock is a Redis mutex; Redis is not part of the migration, so the lock is granted at once.
vi.mock("../../../utils/appointmentlock", async () => ({
  ...(await vi.importActual<typeof import("../../../utils/appointmentlock")>(
    "../../../utils/appointmentlock",
  )),
  withAppointmentLock: async (
    _appointmentId: string,
    fn: (lock: unknown) => Promise<unknown>,
  ) => fn({}),
  renewAppointmentLock: async () => undefined,
  requestLockTiers: () => ({
    withEventCheckoutLock: async (
      _key: unknown,
      fn: (renew: () => Promise<void>) => Promise<unknown>,
    ) => fn(async () => undefined),
    withAppointmentLock: async (
      _appointmentId: string,
      fn: (lock: unknown) => Promise<unknown>,
    ) => fn({}),
  }),
}));
vi.mock("../../../lib/redis", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/redis")>(
    "../../../lib/redis",
  )),
  acquireLock: vi.fn(async () => "tok"),
  releaseLock: vi.fn(async () => undefined),
  isMockRedis: vi.fn(() => false),
  checkRedisHealth: vi.fn(async () => true),
}));
vi.mock("../../../lib/feature-flags", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/feature-flags")>(
    "../../../lib/feature-flags",
  )),
  ENABLE_LIVE_PAYOUTS: true,
}));
vi.mock("../../../lib/payments/payouts/balance-preflight", () => ({
  __esModule: true,
  assertPayoutBalance: vi.fn(async () => ({ ok: true })),
}));
// The bank call: RazorpayX accepts the transfer.
const bankCreatePayout = vi.fn();
vi.mock("../../../lib/payments/payouts/razorpay-payouts", async () => ({
  ...(await vi.importActual<
    typeof import("../../../lib/payments/payouts/razorpay-payouts")
  >("../../../lib/payments/payouts/razorpay-payouts")),
  isRazorpayPayoutsConfigured: () => true,
  resolveRazorpayXCredentials: () => ({ keyId: "k", keySecret: "s" }),
  getRazorpayPayoutsService: () => ({
    listPayouts: async () => ({ entity: "collection", items: [] }),
    createPayout: (...a: unknown[]) => bankCreatePayout(...a),
    fetchPayout: async () => ({ status: "processed" }),
    determinePayoutMode: () => "IMPS",
    generateIdempotencyKey: (id: string) => `idem_${id}`,
  }),
}));

import { POST as cancel } from "../../../app/api/appointments/[appointmentId]/cancel/route";
import { handlePaymentSuccess } from "../../../lib/payments/webhooks/handlers";
import {
  approvePayout,
  createPayoutBatch,
  handlePayoutWebhook,
  processPayoutById,
} from "../../../lib/payments/payouts/payout-service";

const say = (label: string, value: unknown) =>
  console.log(
    `REHEARSAL7 ${label} ${JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? Number(v) : v))}`,
  );

/** Per transaction: debits minus credits; any non-zero row is an unbalanced posting. */
async function unbalancedTransactions() {
  return prisma.$queryRaw<{ id: string; imbalance: bigint }[]>`
    SELECT "transactionId" AS id,
           SUM(CASE WHEN direction = 'DEBIT' THEN "amountPaise" ELSE -"amountPaise" END) AS imbalance
      FROM "LedgerEntry" GROUP BY "transactionId"
    HAVING SUM(CASE WHEN direction = 'DEBIT' THEN "amountPaise" ELSE -"amountPaise" END) <> 0`;
}

async function ledgerFor(where: { paymentId?: string; payoutId?: string }) {
  const txns = await prisma.ledgerTransaction.findMany({
    where,
    select: {
      kind: true,
      idempotencyKey: true,
      entries: {
        select: {
          direction: true,
          amountPaise: true,
          account: { select: { kind: true } },
        },
      },
    },
    orderBy: { postedAt: "asc" },
  });
  return txns.map((t) => ({
    kind: t.kind,
    key: t.idempotencyKey.replace(/[0-9a-f-]{20,}/g, "<id>"),
    debit: t.entries
      .filter((e) => e.direction === "DEBIT")
      .reduce((s, e) => s + Number(e.amountPaise), 0),
    credit: t.entries
      .filter((e) => e.direction === "CREDIT")
      .reduce((s, e) => s + Number(e.amountPaise), 0),
    accounts: [
      ...new Set(t.entries.map((e) => `${e.direction[0]}:${e.account.kind}`)),
    ].sort((a, b) => a.localeCompare(b)),
  }));
}

describe("rehearsal 7", () => {
  it("one booking: capture, then a full-notice cancel that refunds it", async () => {
    const host = await seedHost();
    const buyer = await seedConsultee();
    const startsAt = futureAt(6, 9);
    const booking = await seedOneToOne(
      "consultation",
      host,
      buyer,
      { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
      {
        status: "APPROVED_PENDING_PAYMENT",
        bookingSource: "REQUEST_SUBMITTED",
        isTentative: true,
        payment: { status: "PENDING" },
      },
    );
    const payment = booking.payment!;
    await handlePaymentSuccess(
      payment.paymentIntent,
      booking.captureMetadata,
      Number(payment.amountPaise),
    );
    const captured = await prisma.payment.findUniqueOrThrow({
      where: { id: payment.id },
      select: { paymentStatus: true, amountPaise: true },
    });
    say("payment after capture", captured);
    const afterCapture = await ledgerFor({ paymentId: payment.id });
    say("ledger after capture", afterCapture);
    expect(captured.paymentStatus).toBe("SUCCEEDED");
    expect(afterCapture.length).toBeGreaterThan(0);

    sessionUser.current = {
      id: buyer.userId,
      role: "LEARNER",
      learnerProfileId: buyer.learnerProfileId,
      expertProfileId: null,
      name: "Buyer",
    };
    const res = await cancel(
      new NextRequest(
        `http://localhost/api/appointments/${booking.appointmentId}/cancel`,
        {
          method: "POST",
          body: JSON.stringify({
            reason: "SCHEDULE_CONFLICT",
            ...(await shownCancelBody(booking.appointmentId)),
          }),
          headers: { "Content-Type": "application/json" },
        },
      ),
      { params: Promise.resolve({ appointmentId: booking.appointmentId }) },
    );
    const body = await res.json();
    say("cancel response", { status: res.status, body });
    expect(res.status).toBe(200);

    const refunds = await prisma.refund.findMany({
      where: { paymentId: payment.id },
      select: { status: true, amountPaise: true },
    });
    say("refund rows", refunds);
    say("gateway refund calls", gatewayRefund.mock.calls.length);
    const afterRefund = await ledgerFor({ paymentId: payment.id });
    say("ledger after refund", afterRefund);
    const earnings = await prisma.expertEarnings.findMany({
      where: { paymentId: payment.id },
      select: { status: true, expertSharePaise: true },
    });
    say("expert earnings", earnings);

    expect(refunds.reduce((s, r) => s + Number(r.amountPaise), 0)).toBe(
      Number(payment.amountPaise),
    );
    expect(afterRefund.some((t) => t.kind === "REFUND")).toBe(true);
    for (const t of afterRefund) expect(t.debit).toBe(t.credit);
    expect(await unbalancedTransactions()).toEqual([]);
  });

  it("one payout: batched, sent with the bank call stubbed, settled by the webhook", async () => {
    const host = await seedHost();
    const buyer = await seedConsultee();
    const startsAt = futureAt(7, 9);
    const booking = await seedOneToOne(
      "consultation",
      host,
      buyer,
      { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
      {
        status: "APPROVED_PENDING_PAYMENT",
        bookingSource: "REQUEST_SUBMITTED",
        isTentative: true,
        payment: { status: "PENDING" },
      },
    );
    const payment = booking.payment!;
    await handlePaymentSuccess(
      payment.paymentIntent,
      booking.captureMetadata,
      Number(payment.amountPaise),
    );
    await prisma.payoutAccount.create({
      data: {
        expertProfileId: host.expertProfileId,
        provider: "RAZORPAY",
        accountType: "BANK_ACCOUNT",
        razorpayFundAccId: `fa_rehearsal_${newId()}`,
        isVerified: true,
        nameCheck: "MATCHED",
        isDefault: true,
      },
    });
    // The hold is the product's wait before an earning may leave; the rehearsal does not wait it out.
    const earning = await prisma.expertEarnings.findFirstOrThrow({
      where: { paymentId: payment.id },
    });
    await prisma.expertEarnings.update({
      where: { id: earning.id },
      data: { status: "READY", holdUntilAt: new Date(Date.now() - 60_000) },
    });
    say("earning before the batch", {
      status: "READY",
      expertSharePaise: earning.expertSharePaise,
    });

    const run = await createPayoutBatch([host.expertProfileId]);
    say("batch", run);
    const payout = await prisma.expertPayout.findFirstOrThrow({
      where: { expertProfileId: host.expertProfileId, batchId: run.batchId },
    });
    // An expert's first payout waits for a person; an administrator approves it before the send.
    say("payout after the batch", {
      status: payout.status,
      holdGates: payout.holdGates,
    });
    expect(payout.status).toBe("PENDING");
    await approvePayout(payout.id, (await seedConsultee()).userId);
    bankCreatePayout.mockResolvedValue({
      id: `pout_rehearsal_${newId()}`,
      status: "processing",
    });
    await processPayoutById(payout.id);
    const sent = await prisma.expertPayout.findUniqueOrThrow({
      where: { id: payout.id },
    });
    say("payout after the send", {
      status: sent.status,
      bankCalls: bankCreatePayout.mock.calls.length,
      net: sent.netAmountPaise,
    });
    expect(bankCreatePayout).toHaveBeenCalledTimes(1);

    await handlePayoutWebhook(
      "RAZORPAY",
      sent.providerPayoutId!,
      "COMPLETED",
      undefined,
      `UTR${Date.now()}`,
      payout.id,
    );
    const done = await prisma.expertPayout.findUniqueOrThrow({
      where: { id: payout.id },
    });
    const earningAfter = await prisma.expertEarnings.findUniqueOrThrow({
      where: { id: earning.id },
    });
    say("payout after the webhook", {
      status: done.status,
      earning: earningAfter.status,
    });
    const ledger = await ledgerFor({ payoutId: payout.id });
    say("ledger for the payout", ledger);
    expect(done.status).toBe("COMPLETED");
    expect(ledger.some((t) => t.kind === "PAYOUT")).toBe(true);
    for (const t of ledger) expect(t.debit).toBe(t.credit);
    expect(await unbalancedTransactions()).toEqual([]);
  });
});
