/**
 * A corrected ruling on a mentorship's lost session, on real Postgres: also when goodwill covered part of its refund, and
 * while the plan still runs.
 */
// First: the payout doubles must be registered before any module below loads.
import { describe, expect, it } from "vitest";
import "./harness-payout-mock-setup";
import "./harness-guard-mocks";
import "./harness-incident-walk";
import { expertRows, realRefundsEachTest } from "./harness-class-pay";
import { expertBooks, SHARE, UNIT } from "./harness-pay-by-fault";
import { balancePaise } from "./harness-payouts";
import { deliverFailure } from "./harness-payout-failures";
import { goodwill, heldPlan, outageVoids } from "./harness-plan-pay";
import prisma from "../../../lib/prisma";
import { occurrenceRefundKey } from "../../../lib/booking/seat-session-refund";
import { refundBookingPayment } from "../../../lib/payments/operations/booking-refund";
import { overturnSessionOutcome } from "../../../lib/backoffice/session-outcomes";

realRefundsEachTest();

const OURS = "PLATFORM_OUTAGE";
const THEIRS = "CUT_SHORT";

describe("goodwill covered part of what a plan's lost session owed", () => {
  const GOODWILL = 200_000;
  /** The goodwill nobody owed. */
  const PURE = GOODWILL - (2 * UNIT + GOODWILL - 3 * UNIT);

  it("both parts of the session's ₹1,200 follow the ruling, back and forth, and end with the payout", async () => {
    const p = await heldPlan("COMPLETED");
    await goodwill(p, GOODWILL);
    await outageVoids(p);
    const rule = (outcome: typeof OURS | typeof THEIRS) =>
      overturnSessionOutcome({
        occurrenceId: p.occurrenceId,
        outcome,
        actorUserId: p.host.userId,
      });
    const settled = { status: "COMPLETED", stillOwedToExpert: 0 };
    const bySide = {
      [OURS]: { ...settled, owes: 0, borneByPlatform: PURE + SHARE },
      [THEIRS]: { ...settled, owes: SHARE, borneByPlatform: PURE },
    };
    expect(await expertBooks(p)).toEqual(bySide[OURS]);
    for (const outcome of [THEIRS, OURS, THEIRS, OURS] as const) {
      await rule(outcome);
      expect(await expertBooks(p)).toEqual(bySide[outcome]);
    }
    const taken = (await expertRows(p.paymentId)).reduce(
      (sum, r) => sum + Number(r.refundedSharePaise),
      0,
    );
    expect(taken).toBe(SHARE);

    await deliverFailure(p.providerPayoutId, { code: null }, "reversed");
    expect(await expertBooks(p)).toEqual({
      status: "REVERSED",
      owes: 0,
      borneByPlatform: PURE,
      stillOwedToExpert: SHARE,
    });
  });
});

it.each([
  ["the expert's first", [THEIRS, OURS, THEIRS]],
  ["ours first", [OURS, THEIRS, OURS]],
] as const)(
  "a plan still running, week 1 paid and week 2 ready, %s: week 2's pay goes or stays as if ruled so from the start",
  async (_who, rulings) => {
    const p = await heldPlan("COMPLETED");
    await prisma.mentorship.update({
      where: { id: p.mentorshipId },
      data: {
        status: "APPROVED",
        planEndsAt: new Date(Date.now() + 7 * 86_400_000),
      },
    });
    const [, second] = await expertRows(p.paymentId);
    await prisma.expertEarnings.update({
      where: { id: second.id },
      data: { status: "READY", payoutId: null, paidAt: null },
    });
    const rule = (outcome: typeof OURS | typeof THEIRS) =>
      overturnSessionOutcome({
        occurrenceId: p.occurrenceId,
        outcome,
        actorUserId: p.host.userId,
      });
    /** Their credit or debt, and what of week 2 is still theirs. */
    const stands = async () => {
      const [, week2] = await expertRows(p.paymentId);
      return {
        debt: await balancePaise("EXPERT_RECEIVABLE", p.host.expertProfileId),
        week2: Number(week2.expertSharePaise - week2.refundedSharePaise),
      };
    };
    const [first, ...later] = rulings;
    await rule(first);
    await refundBookingPayment({
      paymentId: p.paymentId,
      amountPaise: UNIT,
      reason: "the session was lost",
      initiatedByUserId: null,
      dedupeKey: occurrenceRefundKey(p.occurrenceId, p.paymentId),
      keepSeatIfPartial: true,
    });
    for (const outcome of [first, ...later]) {
      await rule(outcome);
      const { debt, week2 } = await stands();
      // Week 1's ₹1,200 was sent: with ours they have a second one, as week 2's share or as money to send.
      expect(week2 - debt).toBe(outcome === OURS ? SHARE : 0);
    }
  },
);
