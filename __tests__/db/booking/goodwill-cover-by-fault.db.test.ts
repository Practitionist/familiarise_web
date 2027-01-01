/**
 * Goodwill that covers part of a refund owed for one session, on real Postgres. The session was lost to a platform
 * problem: pay the expert was already sent stays theirs and the platform bears it, whichever part of the refund goes
 * out in cash. Pay not sent is taken back, and an expert's own miss is still their debt. A sale paid in referral
 * credit follows the same rule.
 */
// First: the payout doubles must be registered before any module below loads.
import { describe, expect, it } from "vitest";
import "./harness-payout-mock-setup";
import "./harness-guard-mocks";
import "./harness-incident-walk";
import prisma from "../../../lib/prisma";
import { expertRows, realRefundsEachTest } from "./harness-class-pay";
import { expertBooks, SHARE, UNIT } from "./harness-pay-by-fault";
import { deliverCompletion, deliverFailure } from "./harness-payout-failures";
import {
  coversOf,
  goodwill,
  heldPlan,
  outageVoids,
  saleBalances,
} from "./harness-plan-pay";
import { learnerCancels } from "./harness-class-series";
import { GST_CUTOFF_SELECT } from "../../../lib/payments/billing/supply-date";
import { noRefundPolicy } from "./harness-plans";
import { refundedPaise } from "./harness-refunds";
import { payInCredit } from "./harness-plan-sessions";
import { occurrenceRefundKey } from "../../../lib/booking/seat-session-refund";
import { refundBookingPayment } from "../../../lib/payments/operations/booking-refund";
import { oweLateNoShowRefundTx } from "../../../lib/booking/plan-late-no-show-refund";
import { goodwillCostPaise } from "../../../lib/payments/operations/goodwill-cost";

realRefundsEachTest();

const GOODWILL = 200_000;
const COVERED = 2 * UNIT + GOODWILL - 3 * UNIT;

describe("₹3,000 for two sessions, ₹2,000 of goodwill, then an outage voids one", () => {
  it("the expert was sent ₹2,400: they keep it all, and the platform bears the session's ₹1,200 once", async () => {
    const p = await heldPlan("COMPLETED");
    await goodwill(p, GOODWILL);
    await outageVoids(p);

    expect(await refundedPaise(p.paymentId)).toBe(2 * UNIT);
    expect(await expertBooks(p)).toMatchObject({
      owes: 0,
      stillOwedToExpert: 0,
      // The goodwill the refund did not owe, and the share the expert keeps.
      borneByPlatform: GOODWILL - COVERED + SHARE,
    });
    expect(
      (await expertRows(p.paymentId)).map((r) => Number(r.refundedSharePaise)),
    ).toEqual([0, 0]);
    const books = await saleBalances(p.paymentId);
    expect(books.PLATFORM_FEE).toBe(-(UNIT - SHARE));
    expect(Object.values(books).reduce((sum, paise) => sum + paise, 0)).toBe(0);
  });

  it("nothing was sent: both parts take back the unsent share, as before", async () => {
    const p = await heldPlan("READY");
    await goodwill(p, GOODWILL);
    await outageVoids(p);

    expect(await expertBooks(p)).toMatchObject({
      owes: 0,
      borneByPlatform: GOODWILL - COVERED,
      stillOwedToExpert: SHARE,
    });
  });

  it("the payout failed before the outage and is confirmed after it: the platform bears both parts, and stops when it is handed back", async () => {
    const p = await heldPlan("PROCESSING");
    await goodwill(p, GOODWILL);
    await deliverFailure(p.providerPayoutId, { code: "bank_down" });
    await outageVoids(p);
    const pure = GOODWILL - COVERED;
    expect(await expertBooks(p)).toMatchObject({
      status: "FAILED",
      borneByPlatform: pure,
      stillOwedToExpert: SHARE,
    });

    await deliverCompletion(p.providerPayoutId);
    expect(await expertBooks(p)).toEqual({
      status: "COMPLETED",
      owes: 0,
      borneByPlatform: pure + SHARE,
      stillOwedToExpert: 0,
    });
    // The share it bears is no goodwill: what the goodwill itself cost is read without it.
    const payment = await prisma.payment.findUniqueOrThrow({
      where: { id: p.paymentId },
      select: {
        id: true,
        amountPaise: true,
        taxAmountPaise: true,
        ...GST_CUTOFF_SELECT,
      },
    });
    expect(await goodwillCostPaise(prisma, payment, GOODWILL)).toBe(GOODWILL);

    await deliverFailure(p.providerPayoutId, { code: null }, "reversed");
    expect(await expertBooks(p)).toEqual({
      status: "REVERSED",
      owes: 0,
      borneByPlatform: pure,
      stillOwedToExpert: SHARE,
    });
  });

  it("the pay was at the bank, and the bank hands it back: both parts are taken back, none twice", async () => {
    const p = await heldPlan("COMPLETED");
    await goodwill(p, GOODWILL);
    await outageVoids(p);

    await deliverFailure(p.providerPayoutId, { code: null }, "reversed");

    expect(await expertBooks(p)).toEqual({
      status: "REVERSED",
      owes: 0,
      borneByPlatform: GOODWILL - COVERED,
      stillOwedToExpert: SHARE,
    });
  });
});

it("the learner had cancelled and got nothing back: an outage found later leaves the sent pay with the expert too", async () => {
  const p = await heldPlan("COMPLETED");
  await prisma.mentorship.update({
    where: { id: p.mentorshipId },
    data: {
      sessionsTotal: 3,
      planEndsAt: new Date(Date.now() + 7 * 86_400_000),
    },
  });
  await noRefundPolicy(p.appointmentId);
  // Three sessions of ₹1,000; ₹500 is left to send.
  await goodwill(p, 250_000);
  expect((await learnerCancels(p.learner, p.appointmentId)).status).toBe(200);
  await outageVoids(p);

  expect(await coversOf(p.paymentId)).toBe(1);
  expect(await expertBooks(p)).toMatchObject({ owes: 0 });
});

it("the expert was absent: the part goodwill covered is still their debt", async () => {
  const p = await heldPlan("COMPLETED");
  await goodwill(p, GOODWILL);
  const now = new Date();
  await prisma.appointmentOccurrence.update({
    where: { id: p.occurrenceId },
    data: {
      completionStatus: "VOIDED",
      outcome: "HOST_ABSENT",
      outcomeAt: now,
      outcomeConfirmedAt: now,
      voidedAt: now,
    },
  });
  await prisma.$transaction((tx) =>
    oweLateNoShowRefundTx(tx, {
      appointmentId: p.appointmentId,
      occurrenceId: p.occurrenceId,
      sessionsTotal: 2,
      closedAt: null,
      reason: "the expert was absent",
    }),
  );

  expect((await expertBooks(p)).owes).toBe((COVERED * SHARE) / UNIT);
});

it("a sale paid in referral credit: its one share was in a payout that failed, and the platform bears it once that is confirmed", async () => {
  const p = await heldPlan("PROCESSING");
  await payInCredit(p);
  await prisma.payment.update({
    where: { id: p.paymentId },
    data: {
      originalAmountPaise: BigInt(2 * UNIT),
      legs: {
        create: [{ source: "REFERRAL_CREDIT", amountPaise: BigInt(2 * UNIT) }],
      },
    },
  });
  const [, second] = await expertRows(p.paymentId);
  await prisma.expertEarnings.delete({ where: { id: second.id } });
  await prisma.expertEarnings.updateMany({
    where: { paymentId: p.paymentId },
    data: { cycleOrdinal: null },
  });
  await prisma.expertPayout.update({
    where: { id: p.payout.id },
    data: { amountPaise: BigInt(SHARE), netAmountPaise: BigInt(SHARE) },
  });
  await deliverFailure(p.providerPayoutId, { code: "bank_down" });
  const now = new Date();
  await prisma.appointmentOccurrence.update({
    where: { id: p.occurrenceId },
    data: {
      completionStatus: "VOIDED",
      outcome: "PLATFORM_OUTAGE",
      voidedAt: now,
    },
  });
  await refundBookingPayment({
    paymentId: p.paymentId,
    reason: "the session was lost",
    initiatedByUserId: null,
    dedupeKey: occurrenceRefundKey(p.occurrenceId, p.paymentId),
  });

  await deliverCompletion(p.providerPayoutId);

  expect(await expertBooks(p)).toMatchObject({
    status: "COMPLETED",
    owes: 0,
    borneByPlatform: SHARE,
  });
});
