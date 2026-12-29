/**
 * Pay the platform left with the expert for a session its own problem lost, on real Postgres, when the payout that
 * carried it fails, is confirmed by the bank after all, and is handed back. The expert owes nothing for that pay, the
 * platform bears it only while the bank has it, and a refund for any other cause stays a debt.
 */
// First: the payout doubles must be registered before any module below loads.
import { expect, it } from "vitest";
import "./harness-payout-mock-setup";
import "./harness-guard-mocks";
import "./harness-incident-walk";
import prisma from "../../../lib/prisma";
import {
  expertRows,
  realRefundsEachTest,
  ruled,
  rulesHeld,
} from "./harness-class-pay";
import {
  noMakeUp,
  paySent,
  PRICE,
  SHARE,
  standing,
} from "./harness-pay-by-fault";
import { openPayoutControlsForSuite } from "./harness-payout-controls";
import {
  deliverCompletion,
  deliverFailure,
  payoutOf,
} from "./harness-payout-failures";
import { payoutDoublesForSuite } from "./harness-payout-mocks";
import { outstandingClawbackPaise } from "../../../lib/payments/payouts/clawback-recovery";

openPayoutControlsForSuite();
payoutDoublesForSuite();
realRefundsEachTest();

type World = Awaited<ReturnType<typeof paySent>>;
/** Four sessions' pay is at the bank when a platform problem voids session 4. */
async function keptInFlight(price = PRICE) {
  const w = await paySent(4, false, price);
  await ruled(w.cls, 4, "PLATFORM_OUTAGE");
  await noMakeUp(w, 4);
  return w;
}
const books = async (w: World) => {
  const of = { paymentId: w.seat.paymentId, payoutId: w.payout.id };
  return {
    status: (await payoutOf(w.payout.id)).status,
    owes: await outstandingClawbackPaise(prisma, {
      rail: "EXPERT",
      expertProfileId: w.host.expertProfileId,
    }),
    borneByPlatform: await standing("PLATFORM_GOODWILL", of),
    stillOwedToExpert: -(await standing("EXPERT_PAYABLE", of)) || 0,
  };
};

it("failed, then confirmed: the platform bears the share again; handed back: it stops", async () => {
  const w = await keptInFlight();
  await deliverFailure(w.providerPayoutId, { code: "bank_down" });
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

  for (let delivery = 1; delivery <= 2; delivery += 1) {
    await deliverFailure(w.providerPayoutId, { code: null }, "reversed");
    expect(await books(w)).toEqual({
      status: "REVERSED",
      owes: 0,
      borneByPlatform: 0,
      stillOwedToExpert: 3 * SHARE,
    });
  }
  expect(
    (await expertRows(w.seat.paymentId)).map((r) => r.status).sort(),
  ).toEqual(["READY", "READY", "READY", "REFUNDED"]);
});

it("a session the expert cut short is still a debt when the payout is confirmed late", async () => {
  const w = await keptInFlight();
  await deliverFailure(w.providerPayoutId, { code: "bank_down" });
  await ruled(w.cls, 3, "CUT_SHORT");
  await noMakeUp(w, 3);

  await deliverCompletion(w.providerPayoutId);

  expect(await books(w)).toEqual({
    status: "COMPLETED",
    owes: SHARE,
    borneByPlatform: SHARE,
    stillOwedToExpert: 0,
  });
});

it("a later refund the expert answers for takes another share, so a returned payout ends the platform's cost once", async () => {
  const w = await keptInFlight();
  await deliverCompletion(w.providerPayoutId);
  await ruled(w.cls, 3, "CUT_SHORT");
  await noMakeUp(w, 3);

  await deliverFailure(w.providerPayoutId, { code: null }, "reversed");

  expect(await books(w)).toEqual({
    status: "REVERSED",
    owes: 0,
    borneByPlatform: 0,
    stillOwedToExpert: 2 * SHARE,
  });
});

it("a paisa left on the returned share by rounding takes no session's place", async () => {
  // ₹6,000.13 over four sessions: the first share carries the paisas the others floored.
  const w = await paySent(1, false, 600_013);
  await ruled(w.cls, 1, "PLATFORM_OUTAGE");
  await noMakeUp(w, 1);
  await deliverFailure(w.providerPayoutId, { code: "bank_down" });
  for (const n of [2, 3, 4]) await rulesHeld(w.cls, n);

  const [first, ...rest] = await expertRows(w.seat.paymentId);
  expect(
    Number(first.expertSharePaise - first.refundedSharePaise),
  ).toBeLessThan(5);
  expect(rest.every((r) => r.holdUntilAt !== null)).toBe(true);
});
