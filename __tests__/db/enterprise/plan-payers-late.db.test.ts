/**
 * What a ruling made after a mentorship closed sends to each payer, on real Postgres: the member's part goes back
 * whatever the sponsor organisation is still owed, once, and settling again returns nothing more.
 */
import { describe, expect, it } from "vitest";

import {
  cancelPlan,
  endPlan,
  EXTRA,
  held,
  type Live,
  noRefundTerms,
  parked,
  rule,
  scheduled,
  SESSION,
  standing,
} from "./harness-extra-session";
import { confirmSessionOutcome } from "../../../lib/backoffice/session-outcomes";
import { settleGivenBackSessions } from "../../../lib/payments/billing/removed-sessions";
import prisma from "../../../lib/prisma";
import { runAsRegisteredPlatform } from "../../fixtures/gst-registered";
import { HOUR_MS } from "../booking/harness";
import { sweepOwed } from "../booking/harness-ban";
import { declareOver } from "../booking/harness-incident";
import { BASE, booked, type Charge, planOf, side } from "./harness-member-plan";
import { allFindingsOf, pay, refund } from "./harness-member-charge";

runAsRegisteredPlatform();

/** Every rupee refunded on the booking, and what the member got back. */
async function outcome(c: Charge) {
  await sweepOwed(c.parentId);
  await sweepOwed(c.sideId);
  const { _sum } = await prisma.refund.aggregate({
    where: { paymentId: c.parentId, status: "SUCCEEDED" },
    _sum: { amountPaise: true },
  });
  return {
    booking: Number(_sum.amountPaise ?? 0),
    member: (await side(c)).back,
  };
}
const startsIn = async (plan: Live, hours: number) => {
  const startsAt = new Date(Date.now() + hours * HOUR_MS + 60_000);
  await prisma.appointmentOccurrence.update({
    where: { id: (await standing(plan))[0].id },
    data: { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
  });
};
/** An incident declared later over a session of the past, on a booking made before it. */
async function lostToIncident(c: Charge, sessionId: string) {
  const joinedAt = new Date(Date.now() - 90 * 24 * HOUR_MS);
  await prisma.appointmentParticipant.updateMany({
    where: { appointmentId: c.appointmentId },
    data: { createdAt: joinedAt, holdStartedAt: null },
  });
  await prisma.payment.update({
    where: { id: c.parentId },
    data: { createdAt: joinedAt },
  });
  const { startsAt } = await prisma.appointmentOccurrence.findUniqueOrThrow({
    where: { id: sessionId },
    select: { startsAt: true },
  });
  await declareOver(startsAt, c.sold.host.userId);
}

it("an expert's absence confirmed only after the learner cancelled was held when they did: the sponsor gets its ₹540.00", async () => {
  // Four sessions, two of them past the limit: two held, one missed by the expert, one cancelled an hour before.
  const c = await booked("INVOICE", { cap: 2 });
  await pay(c, 2 * EXTRA);
  await held(planOf(c), 2);
  const third = await parked(planOf(c), 1);
  await startsIn(planOf(c), 1);
  await cancelPlan(planOf(c), "learner");
  expect(await outcome(c)).toEqual({ booking: 0, member: 0 });
  // The verdict was there before the cancel, and nobody had confirmed it.
  const before = new Date(Date.now() - HOUR_MS);
  await prisma.appointmentOccurrence.update({
    where: { id: third },
    data: {
      completionStatus: "VOIDED",
      outcome: "HOST_ABSENT",
      outcomeAt: before,
      voidedAt: before,
      outcomeConfirmedAt: null,
    },
  });
  const { afterCommit } = await prisma.$transaction((tx) =>
    confirmSessionOutcome(tx, { occurrenceId: third, outcome: "HOST_ABSENT" }),
  );
  await afterCommit?.();
  expect(await outcome(c)).toEqual({ booking: SESSION - BASE, member: EXTRA });
  expect(await allFindingsOf(c)).toEqual([]);
});

/** The money that went back stays as it is, and the daily money check finds nothing, now and once the plan is closed again. */
async function staysAt(c: Charge, got: Awaited<ReturnType<typeof outcome>>) {
  expect(await outcome(c)).toEqual(got);
  expect(await allFindingsOf(c)).toEqual([]);
  await endPlan(planOf(c));
  expect(await outcome(c)).toEqual(got);
}

describe("the sponsor already got more by hand than the session's part", () => {
  const overpaid = async () => {
    const c = await booked("INVOICE");
    await pay(c, EXTRA);
    await refund(c, SESSION);
    return c;
  };

  it.each(["PLATFORM_OUTAGE", "HOST_ABSENT", "an incident"] as const)(
    "one the learner's cancel left cut short, then %s: the member's ₹3,354.00 goes back",
    async (ruling) => {
      const c = await overpaid();
      await held(planOf(c), 3);
      await noRefundTerms(planOf(c));
      const fourth = await parked(planOf(c), 0);
      await rule(planOf(c), fourth, "CUT_SHORT");
      await cancelPlan(planOf(c), "learner");
      expect(await outcome(c)).toEqual({ booking: SESSION, member: 0 });
      if (ruling === "an incident") await lostToIncident(c, fourth);
      else await rule(planOf(c), fourth, ruling);
      await staysAt(c, { booking: SESSION, member: EXTRA });
    },
  );

  it("one held when the plan ended, then lost to an incident: the member's ₹3,354.00 goes back", async () => {
    const c = await booked("INVOICE");
    await pay(c, EXTRA);
    await held(planOf(c), 4);
    const [last] = await standing(planOf(c));
    await endPlan(planOf(c));
    await refund(c, SESSION);
    await lostToIncident(c, last.id);
    await staysAt(c, { booking: SESSION, member: EXTRA });
  });
});

it("the whole price was refunded after the plan ended, then an incident takes a session: nothing more moves", async () => {
  const c = await booked("INVOICE");
  await pay(c, EXTRA);
  await held(planOf(c), 4);
  const [last] = await standing(planOf(c));
  await endPlan(planOf(c));
  await refund(c);
  const back = await outcome(c);
  expect(back.member).toBe(EXTRA);
  await lostToIncident(c, last.id);
  await staysAt(c, back);
});

describe("settled again and again, on odd amounts and at any share", () => {
  class Undo extends Error {}

  /** The part of an extra charge cancelled late that its first settlement returned, and what each later one leaves of it. */
  async function settledFourTimes(
    plan: Live,
    [basePaise, surchargePaise, taxPaise]: readonly number[],
    refundPct: number,
  ) {
    const left: { marginalPaise: number; parts: number }[] = [];
    const marginalPaise = basePaise + surchargePaise + taxPaise;
    const undone = prisma.$transaction(async (tx) => {
      const ofPlan = { bookingUtilization: { paymentId: plan.parentId } };
      await tx.overageEvent.deleteMany({
        where: { ...ofPlan, batchKey: { startsWith: "removed:" } },
      });
      const { id, paymentId } = await tx.overageEvent.findFirstOrThrow({
        where: ofPlan,
        select: { id: true, paymentId: true },
      });
      await tx.overageEvent.update({
        where: { id },
        data: { basePaise, surchargePaise, marginalPaise },
      });
      if (paymentId && paymentId !== plan.parentId) {
        const data = { amountPaise: marginalPaise };
        await tx.payment.update({
          where: { id: paymentId },
          data: {
            ...data,
            originalAmountPaise: marginalPaise - taxPaise,
            taxAmountPaise: taxPaise,
          },
        });
        await tx.paymentLeg.updateMany({ where: { paymentId }, data });
      }
      const stored = await tx.systemEvent.findFirstOrThrow({
        where: { correlationId: `plan-cancel-quote:${plan.appointmentId}` },
        select: { id: true, context: true },
      });
      const context = JSON.parse(JSON.stringify(stored.context));
      context.quote.policy.tiers = [
        { hoursBefore: 24, refundPct: 100 },
        { hoursBefore: 2, refundPct },
        { hoursBefore: 0, refundPct: 0 },
      ];
      await tx.systemEvent.update({
        where: { id: stored.id },
        data: { context },
      });
      for (let n = 0; n < 4; n += 1) {
        await settleGivenBackSessions(tx, plan.appointmentId);
        const event = await tx.overageEvent.findUniqueOrThrow({
          where: { id },
          select: { marginalPaise: true },
        });
        const parts = await tx.overageEvent.count({
          where: { ...ofPlan, batchKey: { startsWith: `removed:${id}:` } },
        });
        left.push({ marginalPaise: event.marginalPaise, parts });
      }
      throw new Undo();
    });
    await expect(undone).rejects.toThrow(Undo);
    return left;
  }

  it.each(["CHARGE_MEMBER", "CHARGE_ORG"] as const)(
    "%s: only the first returns anything, and none fails",
    async (overageBehavior) => {
      const plan = await scheduled("INVOICE", {
        cap: 3,
        terms: { overageBehavior },
      });
      await held(plan, 3);
      await startsIn(plan, 10);
      await cancelPlan(plan, "learner");
      // The sponsor's own charge on a booking it paid for holds no price of the session, only what is added to it.
      const ofBase = overageBehavior === "CHARGE_MEMBER" ? 1 : 0;
      for (const [base, refundPct] of [
        [300_001, 50],
        [299_999, 33],
        [299_993, 67],
        [123_457, 1],
        [7_919, 99],
        [103, 50],
      ]) {
        const surcharge = Math.floor(base / 10);
        const amounts = [base * ofBase, surcharge, Math.floor(surcharge / 5)];
        const whole = amounts.reduce((sum, paise) => sum + paise, 0);
        const [first, ...later] = await settledFourTimes(
          plan,
          amounts,
          refundPct,
        );
        // Each of the amounts it is made of rounds in our favour.
        const kept = (whole * (100 - refundPct)) / 100;
        expect(first.marginalPaise).toBeGreaterThanOrEqual(kept);
        expect(first.marginalPaise).toBeLessThan(kept + 4);
        expect(later).toEqual([first, first, first]);
      }
    },
    120_000,
  );
});
