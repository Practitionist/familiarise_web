/**
 * A payout marked failed, then a session it had paid for ruled not held, then the bank confirms the payout, on real
 * Postgres. The platform bears the part its own problem lost, once, also when the bank hands the payout back later; a
 * session the expert missed stays their debt.
 */
// First: the payout doubles must be registered before any module below loads.
import { describe, expect, it } from "vitest";
import "./harness-payout-mock-setup";
import "./harness-guard-mocks";
import "./harness-incident-walk";
import {
  expertRows,
  realRefundsEachTest,
  ruled,
  rulesHeld,
} from "./harness-class-pay";
import {
  expertBooks as books,
  noMakeUp,
  paySent,
  SHARE,
  UNIT,
} from "./harness-pay-by-fault";
import { openPayoutControlsForSuite } from "./harness-payout-controls";
import {
  deliverCompletion,
  deliverFailure,
  mintApproved,
  send,
} from "./harness-payout-failures";
import { payoutDoublesForSuite, razorpayX } from "./harness-payout-mocks";
import { occurrenceRefundKey } from "../../../lib/booking/seat-session-refund";
import { refundBookingPayment } from "../../../lib/payments/operations/booking-refund";
import { runReconcileLedgers } from "../../../scripts/reconcile/reconcile-ledgers";
import { releaseEarningsFromHold } from "../../../scripts/earnings/release-earnings";

openPayoutControlsForSuite();
payoutDoublesForSuite();
realRefundsEachTest();

type World = Awaited<ReturnType<typeof paySent>>;

/** The pay of the first `held` sessions was sent and the payout is marked failed. */
async function failedPayout(held = 4) {
  const w = await paySent(held, false);
  await deliverFailure(w.providerPayoutId, { code: "bank_down" });
  return w;
}
async function lost(
  w: World,
  number: number,
  outcome: "PLATFORM_OUTAGE" | "CUT_SHORT" = "PLATFORM_OUTAGE",
) {
  await ruled(w.cls, number, outcome);
  await noMakeUp(w, number);
}
/** The bank hands the confirmed payout back, told twice. */
async function handedBack(w: World) {
  for (let delivery = 1; delivery <= 2; delivery += 1) {
    await deliverFailure(w.providerPayoutId, { code: null }, "reversed");
  }
}

it("a platform problem: the expert owes nothing, the platform bears the share once, and hands it back with the payout", async () => {
  const w = await failedPayout();
  await lost(w, 4);
  expect(await books(w)).toEqual({
    status: "FAILED",
    owes: 0,
    borneByPlatform: 0,
    stillOwedToExpert: 3 * SHARE,
  });

  for (let delivery = 1; delivery <= 2; delivery += 1) {
    await deliverCompletion(w.providerPayoutId);
    expect(await books(w)).toEqual({
      status: "COMPLETED",
      owes: 0,
      borneByPlatform: SHARE,
      stillOwedToExpert: 0,
    });
  }
  const { findings } = await runReconcileLedgers({ scope: "full" });
  expect(findings.filter((f) => f.paymentId === w.seat.paymentId)).toEqual([]);

  await handedBack(w);
  expect(await books(w)).toEqual({
    status: "REVERSED",
    owes: 0,
    borneByPlatform: 0,
    stillOwedToExpert: 3 * SHARE,
  });
});

it("two causes in one payout: only the platform's session is borne, the expert's is their debt until the bank hands it back", async () => {
  const w = await failedPayout();
  await lost(w, 4);
  await lost(w, 3, "CUT_SHORT");

  await deliverCompletion(w.providerPayoutId);
  expect(await books(w)).toEqual({
    status: "COMPLETED",
    owes: SHARE,
    borneByPlatform: SHARE,
    stillOwedToExpert: 0,
  });

  await handedBack(w);
  expect(await books(w)).toEqual({
    status: "REVERSED",
    owes: 0,
    borneByPlatform: 0,
    stillOwedToExpert: 2 * SHARE,
  });
});

it("part of a share: the platform bears that part, and the rest is still the expert's", async () => {
  const w = await failedPayout();
  await ruled(w.cls, 4, "PLATFORM_OUTAGE");
  await refundBookingPayment({
    paymentId: w.seat.paymentId,
    amountPaise: UNIT / 2,
    reason: "half of the lost session",
    initiatedByUserId: null,
    dedupeKey: occurrenceRefundKey(w.cls.occurrenceIds[3], w.seat.paymentId),
    keepSeatIfPartial: true,
  });

  await deliverCompletion(w.providerPayoutId);

  expect(await books(w)).toEqual({
    status: "COMPLETED",
    owes: 0,
    borneByPlatform: SHARE / 2,
    stillOwedToExpert: 0,
  });
});

it("session 1 was paid and lost with three still ahead: confirmed late, it is paid on top of the three held, as when the payout never failed", async () => {
  const w = await failedPayout(1);
  await lost(w, 1);
  await deliverCompletion(w.providerPayoutId);
  for (const n of [2, 3, 4]) await rulesHeld(w.cls, n);
  await releaseEarningsFromHold();

  expect(await books(w)).toEqual({
    status: "COMPLETED",
    owes: 0,
    borneByPlatform: SHARE,
    stillOwedToExpert: 3 * SHARE,
  });
  const due = (await expertRows(w.seat.paymentId)).filter(
    (r) => r.status === "READY" || r.status === "PAID",
  );
  expect(due).toHaveLength(3);
});

it.each([
  [
    "to the platform's: it bears the share",
    "CUT_SHORT",
    "PLATFORM_OUTAGE",
    0,
    SHARE,
  ],
  [
    "to the expert's: they owe the share",
    "PLATFORM_OUTAGE",
    "CUT_SHORT",
    SHARE,
    0,
  ],
] as const)(
  "staff correct the fault before the bank confirms, %s",
  async (_who, first, corrected, owes, borneByPlatform) => {
    const w = await failedPayout();
    await lost(w, 4, first);
    await ruled(w.cls, 4, corrected);

    await deliverCompletion(w.providerPayoutId);

    expect(await books(w)).toMatchObject({ owes, borneByPlatform });
  },
);

describe("the shares moved to a later payout before the bank confirmed the first", () => {
  async function nextPayout(w: World) {
    const next = await mintApproved(w.host.expertProfileId);
    await deliverCompletion(await send(next.id, razorpayX.createPayout));
    return { amountPaise: Number(next.amountPaise) };
  }

  it("the session was lost before the second: the first's part of it is borne, and the three paid twice are owed back", async () => {
    const w = await failedPayout();
    await lost(w, 4);
    expect((await nextPayout(w)).amountPaise).toBe(3 * SHARE);

    await deliverCompletion(w.providerPayoutId);

    expect(await books(w)).toMatchObject({
      owes: 3 * SHARE,
      borneByPlatform: SHARE,
    });
  });

  it("the session was lost after the second: the platform bears it there, never a second time on the first", async () => {
    const w = await failedPayout();
    expect((await nextPayout(w)).amountPaise).toBe(4 * SHARE);
    await lost(w, 4);
    expect(await books(w)).toMatchObject({ owes: 0, borneByPlatform: SHARE });

    await deliverCompletion(w.providerPayoutId);

    expect(await books(w)).toMatchObject({
      owes: 4 * SHARE,
      borneByPlatform: SHARE,
    });
  });
});
