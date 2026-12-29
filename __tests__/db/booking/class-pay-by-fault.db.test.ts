/**
 * Who bears a refund of a session whose pay the bank already had, on real Postgres. The expert missed it or cut it
 * short: their share comes back from later pay. A platform problem lost it: the expert keeps it and the platform bears
 * it, also when a later refund or the bank's return of the payout touches the same sale. A learner who left keeps
 * paying only for the sessions that stand.
 */
// First: the payout doubles must be registered before any module below loads.
import { describe, expect, it } from "vitest";
import "./harness-payout-mock-setup";
import "./harness-guard-mocks";
import "./harness-incident-walk";
import prisma from "../../../lib/prisma";
import { seedHost } from "./harness";
import { sweepOwed } from "./harness-ban";
import {
  DAY_MS,
  expertRows,
  realRefundsEachTest,
  ruled,
  rulesHeld,
  soloClassWithSeat,
} from "./harness-class-pay";
import { openPayoutControlsForSuite } from "./harness-payout-controls";
import {
  deliverCompletion,
  deliverFailure,
  mintApproved,
  seedVerifiedAccount,
  send,
} from "./harness-payout-failures";
import { payoutDoublesForSuite, razorpayX } from "./harness-payout-mocks";
import {
  balancePaise,
  clawbacksAgainst,
  journals,
  tdsReversedPaise,
} from "./harness-payouts";
import { refundedPaise } from "./harness-refunds";
import { leaveAsShown } from "./harness-seat-leave";
import { seedUser } from "../seed";
import { refundBookingPayment } from "../../../lib/payments/operations/booking-refund";
import { runReconcileLedgers } from "../../../scripts/reconcile/reconcile-ledgers";
import { settleCancelledSessions } from "../../../scripts/appointments/settle-cancelled-sessions";
import { releaseEarningsFromHold } from "../../../scripts/earnings/release-earnings";

openPayoutControlsForSuite();
payoutDoublesForSuite();
realRefundsEachTest();

const PRICE = 600_000;
const UNIT = 150_000;
/** One session's share of the expert. */
const SHARE = 120_000;

type World = Awaited<ReturnType<typeof soloClassWithSeat>>;

/** The expert's own class, sessions 1 to `held` held and their pay sent a month ago; `paid` leaves it completed. */
async function paySent(held: number, paid = true) {
  const host = await seedHost();
  await seedVerifiedAccount(host.expertProfileId);
  const w = await soloClassWithSeat(host, PRICE);
  for (let n = 1; n <= held; n += 1) await rulesHeld(w.cls, n);
  await releaseEarningsFromHold();
  const payout = await mintApproved(host.expertProfileId);
  const providerPayoutId = await send(payout.id, razorpayX.createPayout);
  if (paid) await deliverCompletion(providerPayoutId);
  const sentAt = new Date(Date.now() - 30 * DAY_MS);
  await prisma.expertPayout.update({
    where: { id: payout.id },
    data: { sendStartedAt: sentAt, ...(paid ? { processedAt: sentAt } : {}) },
  });
  return { ...w, payout, providerPayoutId };
}

/** The class gives no make-up for the session in its fourteen days, so each seat is refunded for it. */
async function noMakeUp(w: World, number: number) {
  const missedAt = new Date(Date.now() - 20 * DAY_MS);
  await prisma.appointmentOccurrence.update({
    where: { id: w.cls.occurrenceIds[number - 1] },
    data: {
      voidedAt: missedAt,
      outcomeAt: missedAt,
      outcomeConfirmedAt: missedAt,
    },
  });
  await settleCancelledSessions();
  await sweepOwed(w.seat.paymentId);
}

/** Each share as its status and what it still owes the expert. */
const sharesOf = async (paymentId: string) =>
  (await expertRows(paymentId)).map((r) => [
    r.status,
    Number(r.expertSharePaise) - Number(r.refundedSharePaise),
  ]);

const owes = (w: World) =>
  balancePaise("EXPERT_RECEIVABLE", w.host.expertProfileId);

const platformCost = async (paymentId: string) =>
  journals({ paymentId, idempotencyKey: { startsWith: "kept-pay" } });

describe("every session was held and paid, then the last is ruled not held and no make-up comes", () => {
  it("the expert cut it short: the share is a debt taken from later pay", async () => {
    const w = await paySent(4);
    await ruled(w.cls, 4, "CUT_SHORT");
    await noMakeUp(w, 4);

    expect(await refundedPaise(w.seat.paymentId)).toBe(UNIT);
    // The debt and the tax the payout had withheld on it make the whole share.
    expect((await owes(w)) + (await tdsReversedPaise(w.payout.id))).toBe(SHARE);
    expect(await clawbacksAgainst(w.payout.id)).toHaveLength(1);
    expect(await platformCost(w.seat.paymentId)).toEqual([]);
  });

  it("a platform problem: the learner gets the same, the expert keeps the pay and the platform bears it", async () => {
    const w = await paySent(4);
    await ruled(w.cls, 4, "PLATFORM_OUTAGE");
    await noMakeUp(w, 4);

    expect(await refundedPaise(w.seat.paymentId)).toBe(UNIT);
    expect(await owes(w)).toBe(0);
    expect(await sharesOf(w.seat.paymentId)).toEqual(
      Array.from({ length: 4 }, () => ["PAID", SHARE]),
    );
    expect(await platformCost(w.seat.paymentId)).toEqual([
      [`CREDIT PLATFORM_FEE ${SHARE}`, `DEBIT PLATFORM_GOODWILL ${SHARE}`],
    ]);
    // The sale's payable was paid in full, and nothing of it was reversed.
    expect(await balancePaise("EXPERT_PAYABLE", w.host.expertProfileId)).toBe(
      0,
    );
    const { findings } = await runReconcileLedgers({ scope: "full" });
    expect(findings.filter((f) => f.paymentId === w.seat.paymentId)).toEqual(
      [],
    );

    // A later refund of the rest takes back only the other three shares.
    await refundBookingPayment({
      paymentId: w.seat.paymentId,
      amountPaise: PRICE - UNIT,
      reason: "the learner is refunded in full",
      initiatedByUserId: (await seedUser("ADMIN")).userId,
      dedupeKey: `ops:${w.seat.paymentId}`,
    });
    expect((await owes(w)) + (await tdsReversedPaise(w.payout.id))).toBe(
      3 * SHARE,
    );
  });
});

describe("session 1's pay was sent, sessions 2 to 4 are still ahead", () => {
  it.each([
    ["the expert cut it short: three shares in all", "CUT_SHORT", 3],
    [
      "a platform problem: the sent share stays on top of the three sessions held",
      "PLATFORM_OUTAGE",
      4,
    ],
  ] as const)("%s", async (_why, outcome, due) => {
    const w = await paySent(1);
    await ruled(w.cls, 1, outcome);
    await noMakeUp(w, 1);
    for (const n of [2, 3, 4]) await rulesHeld(w.cls, n);
    await releaseEarningsFromHold();

    const rows = await sharesOf(w.seat.paymentId);
    expect(
      rows
        .filter(([status]) => status === "PAID" || status === "READY")
        .reduce((sum, [, paise]) => sum + Number(paise), 0),
    ).toBe(due * SHARE);
    expect(await owes(w)).toBe(0);
  });
});

it("the bank hands back a payout with a share the platform had left with the expert: that share is not paid again", async () => {
  const w = await paySent(4, false);
  await ruled(w.cls, 4, "PLATFORM_OUTAGE");
  await noMakeUp(w, 4);
  expect(await platformCost(w.seat.paymentId)).toHaveLength(1);

  await deliverFailure(w.providerPayoutId, { code: "bank_down" });

  const rows = await sharesOf(w.seat.paymentId);
  expect(rows.filter(([s]) => s === "READY")).toHaveLength(3);
  expect(rows.filter(([s]) => s === "REFUNDED")).toEqual([["REFUNDED", 0]]);
  expect(await platformCost(w.seat.paymentId)).toContainEqual([
    `CREDIT PLATFORM_GOODWILL ${SHARE}`,
    `DEBIT EXPERT_PAYABLE ${SHARE}`,
  ]);
});

describe("a learner who left", () => {
  /** Session 1 was held; the learner left hours before session 2, so half of it is refunded and half stays. */
  async function leftLate() {
    const host = await seedHost();
    await seedVerifiedAccount(host.expertProfileId);
    const w = await soloClassWithSeat(host, PRICE);
    await rulesHeld(w.cls, 1);
    const soon = new Date(Date.now() + 5 * 3_600_000);
    await prisma.appointmentOccurrence.update({
      where: { id: w.cls.occurrenceIds[1] },
      data: { startsAt: soon, endsAt: new Date(soon.getTime() + 3_600_000) },
    });
    await leaveAsShown({
      kind: "class",
      eventId: w.cls.classId,
      userId: w.seat.userId,
    });
    await sweepOwed(w.seat.paymentId);
    expect(await refundedPaise(w.seat.paymentId)).toBe(2.5 * UNIT);
    await releaseEarningsFromHold();
    return w;
  }

  it("a session ruled cut short afterwards takes its own unsent share back and leaves what the late notice kept", async () => {
    const w = await leftLate();
    const before = await expertRows(w.seat.paymentId);
    expect(before.map((r) => r.status)).toEqual([
      "READY",
      "PENDING",
      "REFUNDED",
      "REFUNDED",
    ]);
    expect(before[1].holdUntilAt).not.toBeNull();

    await ruled(w.cls, 1, "CUT_SHORT");
    await releaseEarningsFromHold();
    const [first, second] = await expertRows(w.seat.paymentId);
    expect({ status: first.status, date: first.holdUntilAt }).toEqual({
      status: "PENDING",
      date: null,
    });
    expect(second.holdUntilAt).toEqual(before[1].holdUntilAt);
    expect(Number(second.expertSharePaise - second.refundedSharePaise)).toBe(
      SHARE / 2,
    );

    // The learner who left is owed that session, so the ruling stands.
    await expect(ruled(w.cls, 1, "HELD")).rejects.toMatchObject({
      code: "OUTCOME_SETTLED",
    });
  });
});
