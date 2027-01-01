/** @vitest-environment node */
/** A mentorship set in two programme periods: each session goes back to the period that counted it. */
import { describe, expect, it } from "vitest";

import {
  cancelPlan,
  drop,
  endPlan,
  held,
  type Live,
  parked,
  rowsOf,
  rule,
  schedule,
  scheduled,
  standing,
  takeOffPlan,
} from "./harness-extra-session";
import { PLAN_CANCEL_QUOTE_PREFIX } from "../../../lib/booking/plan-cancel-quote";
import {
  givenBackAtClose,
  readMeteredBooking,
} from "../../../lib/payments/billing/kept-sessions";
import prisma from "../../../lib/prisma";
import { runAsRegisteredPlatform } from "../../fixtures/gst-registered";
import { allFindingsOf, checkOf } from "./harness-member-charge";
import { ofOrg } from "./harness-mentorship-limit";
import { seedCase, seedUser } from "../seed";

runAsRegisteredPlatform();

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** Closes the member's period and opens the next one on the same programme. */
async function nextPeriod({ orgId }: Pick<Live, "orgId">) {
  const now = Date.now();
  const first = await prisma.programAssignment.findFirstOrThrow({
    where: ofOrg(orgId),
    orderBy: { periodEnd: "desc" },
  });
  await prisma.programAssignment.update({
    where: { id: first.id },
    data: {
      periodStart: new Date(now - 60 * DAY_MS),
      periodEnd: new Date(now - 1_000),
    },
  });
  await prisma.programAssignment.create({
    data: {
      programId: first.programId,
      orgMembershipId: first.orgMembershipId,
      periodStart: new Date(now - 1_000),
      periodEnd: new Date(now + 30 * DAY_MS),
    },
  });
}

/** Three ₹1,000 sessions' worth of a plan: two set in the first period, one in the next. */
async function twoPeriods(
  options: Omit<NonNullable<Parameters<typeof scheduled>[1]>, "set"> = {
    cap: 10,
  },
) {
  const plan = await scheduled("INVOICE", { sessions: 3, ...options, set: 2 });
  await nextPeriod(plan);
  await prisma.mentorship.update({
    where: { id: plan.eventId },
    data: { sessionsPerWeek: 3 },
  });
  await schedule(plan);
  expect(await rowsOf(plan)).toHaveLength(3);
  expect(await used(plan)).toEqual([2, 1]);
  return plan;
}
const periods = ({ orgId }: Pick<Live, "orgId">) =>
  prisma.programAssignment.findMany({
    where: ofOrg(orgId),
    orderBy: { periodStart: "asc" },
    select: { engagementsUsed: true, consumedPaise: true, overageCount: true },
  });
const used = async (plan: Live) =>
  (await periods(plan)).map((p) => p.engagementsUsed);

/** Puts the plan's sessions, in the order they were set, so many hours from now. */
async function startIn(plan: Live, hours: readonly number[]) {
  const { appointmentIds } = await prisma.bookingUtilization.findFirstOrThrow({
    where: { paymentId: plan.parentId },
    select: { appointmentIds: true },
  });
  // All go far away first, so none lands on another's old hour.
  const far = hours.map((_, i) => (60 + i) * 24);
  const moves = [...far, ...hours].map((at, i) => ({
    id: appointmentIds[i % hours.length],
    startsAt: new Date(Date.now() + at * HOUR_MS + 60_000),
  }));
  for (const { id, startsAt } of moves) {
    await prisma.appointmentOccurrence.update({
      where: { id },
      data: { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    });
  }
}

/** Support's approved refund that takes this session off the plan. */
async function refundedByName(plan: Live, occurrenceId: string) {
  const { id: caseId } = await seedCase(plan.userId);
  const { userId } = await seedUser("STAFF");
  await prisma.supportFinancialRecommendation.create({
    data: {
      caseId,
      paymentId: plan.parentId,
      amountPaise: 300_000,
      reason: "The call dropped",
      proposedById: userId,
      clientActionId: `named-${occurrenceId}`,
      isApproved: true,
      decidedAt: new Date(),
      decidedById: (await seedUser("ADMIN")).userId,
      decisionReason: "The logs show it",
      sessionsRemoved: 1,
      coveredOccurrenceIds: [occurrenceId],
    },
  });
}

/** The learner had moved the plan's last counted session `hoursBefore` it started. */
async function movedByLearner(plan: Live, hoursBefore: number) {
  const { appointmentIds } = await prisma.bookingUtilization.findFirstOrThrow({
    where: { paymentId: plan.parentId },
    select: { appointmentIds: true },
  });
  const { ordinal } = await prisma.appointmentOccurrence.findUniqueOrThrow({
    where: { id: appointmentIds.at(-1)! },
    select: { ordinal: true },
  });
  await prisma.rescheduleRequest.create({
    data: {
      appointmentId: plan.appointmentId,
      status: "ACCEPTED",
      initiatedById: plan.userId,
      initiatorRole: "LEARNER",
      expiresAt: new Date(),
      releasedOccurrenceIds: [],
      releasedSessions: [
        {
          ordinal,
          startsAt: new Date(Date.now() + hoursBefore * HOUR_MS).toISOString(),
        },
      ],
    },
  });
}

describe("a mentorship set in two periods", () => {
  it("two held in the first, the one of the second dropped and never replaced: the second gets its use back", async () => {
    const plan = await twoPeriods();
    await held(plan, 2);
    await drop(plan);
    await endPlan(plan);
    expect(await used(plan)).toEqual([2, 0]);
    expect(await allFindingsOf(plan)).toEqual([]);
  });
  it("cancelled by the expert with nothing held: both periods are empty, and the refund is not rolled back", async () => {
    const plan = await twoPeriods();
    await cancelPlan(plan, "expert");
    expect(await used(plan)).toEqual([0, 0]);
    expect(
      await prisma.refund.count({ where: { paymentId: plan.parentId } }),
    ).toBe(1);
    expect(await allFindingsOf(plan)).toEqual([]);
  });
  it("our team takes one session off the running plan: it comes off the period that set it last", async () => {
    const plan = await twoPeriods();
    await drop(plan);
    await takeOffPlan(plan);
    expect(await used(plan)).toEqual([2, 0]);
    expect(await allFindingsOf(plan)).toEqual([]);
  });
  it("one of each period is dropped and one of them refunded: the next session set takes the place of the other", async () => {
    const plan = await twoPeriods();
    await drop(plan);
    await drop(plan);
    await takeOffPlan(plan);
    expect(await used(plan)).toEqual([2, 0]);
    await schedule(plan);
    expect(await standing(plan)).toHaveLength(2);
    expect(await used(plan)).toEqual([2, 0]);
    await cancelPlan(plan, "expert");
    expect(await used(plan)).toEqual([0, 0]);
    expect(await allFindingsOf(plan)).toEqual([]);
  });
  it("our team refunds the first period's lost session by name, and another dropped one is set again: each period keeps its own", async () => {
    const plan = await twoPeriods();
    const lost = await parked(plan);
    await rule(plan, lost, "PLATFORM_OUTAGE");
    await drop(plan);
    await refundedByName(plan, lost);
    await takeOffPlan(plan);
    expect(await used(plan)).toEqual([1, 1]);
    await schedule(plan);
    expect(await used(plan)).toEqual([1, 1]);
    await cancelPlan(plan, "expert");
    expect(await used(plan)).toEqual([0, 0]);
    expect(await allFindingsOf(plan)).toEqual([]);
  });
  it("one of the first period is dropped and set again in the second: it keeps the use it had", async () => {
    const plan = await twoPeriods();
    await drop(plan, 2);
    expect(await used(plan)).toEqual([2, 1]);
    await schedule(plan);
    expect(await used(plan)).toEqual([2, 1]);
    await cancelPlan(plan, "expert");
    expect(await used(plan)).toEqual([0, 0]);
  });
  it("a budget in rupees: the paise go back to the period that spent them", async () => {
    const plan = await twoPeriods({ pool: { creditBudgetPaise: 5_000_000 } });
    const spent = async () => (await periods(plan)).map((p) => p.consumedPaise);
    expect(await spent()).toEqual([600_000, 300_000]);
    await held(plan, 2);
    await drop(plan);
    await endPlan(plan);
    expect(await used(plan)).toEqual([2, 0]);
    expect(await spent()).toEqual([600_000, 0]);
    expect(await allFindingsOf(plan)).toEqual([]);
  });
  it("the learner cancels, and one they had moved to next week keeps its 10 hours' notice: it is the one that still counts", async () => {
    const plan = await twoPeriods();
    await startIn(plan, [30, 50, 7 * 24]);
    await movedByLearner(plan, 10);
    await cancelPlan(plan, "learner");
    expect(await used(plan)).toEqual([0, 1]);
    expect(await allFindingsOf(plan)).toEqual([]);

    // A cancel priced before the sessions' ids were kept with it is read by their starts.
    const kept = async () =>
      (
        await givenBackAtClose(
          prisma,
          (await readMeteredBooking(prisma, { id: plan.parentId }))!,
        )
      ).kept.sessions;
    const byId = await kept();
    expect([...byId!.values()]).toEqual([0.5]);
    await prisma.$executeRaw`
      UPDATE "SystemEvent" SET context = jsonb_set(context, '{quote,scheduledStarts}',
        (SELECT jsonb_agg(start - 'sessionId') FROM jsonb_array_elements(context->'quote'->'scheduledStarts') start))
      WHERE "correlationId" = ${`${PLAN_CANCEL_QUOTE_PREFIX}${plan.appointmentId}`}`;
    expect(await kept()).toEqual(byId);
  });
  it("a budget in rupees, one cancelled for half and one for nothing: each period keeps what its own session cost", async () => {
    const plan = await twoPeriods({ pool: { creditBudgetPaise: 5_000_000 } });
    await startIn(plan, [10, 48, 1]);
    await cancelPlan(plan, "learner");
    expect(await used(plan)).toEqual([1, 1]);
    expect((await periods(plan)).map((p) => p.consumedPaise)).toEqual([
      150_000, 300_000,
    ]);
    expect(await allFindingsOf(plan)).toEqual([]);
  });
  it("an extra session past each period's limit: each count of extra ones falls in its own period", async () => {
    const plan = await twoPeriods({
      cap: 0,
      terms: { overageBehavior: "CHARGE_ORG" },
    });
    const extra = async () => (await periods(plan)).map((p) => p.overageCount);
    expect(await extra()).toEqual([1, 1]);
    await cancelPlan(plan, "expert");
    expect(await used(plan)).toEqual([0, 0]);
    expect(await extra()).toEqual([0, 0]);
    expect(await allFindingsOf(plan)).toEqual([]);
  });
  it("the daily check names a booking that gave one period more than it counted there", async () => {
    const plan = await twoPeriods();
    const rows = await prisma.usageLedgerEntry.findMany({
      where: { paymentId: plan.parentId },
      orderBy: { createdAt: "asc" },
    });
    // Two uses of the first period taken off the second, with the counter moved alike.
    await prisma.usageLedgerEntry.create({
      data: {
        programAssignmentId: rows[1].programAssignmentId,
        orgMembershipId: rows[1].orgMembershipId,
        paymentId: plan.parentId,
        engagementsConsumed: -2,
        priceAtBookingPaise: 0,
      },
    });
    await prisma.programAssignment.update({
      where: { id: rows[1].programAssignmentId! },
      data: { engagementsUsed: { decrement: 2 } },
    });
    const findings = await checkOf(plan);
    expect(
      findings.filter((f) => f.kind === "PROGRAM_PERIOD_RETURNED_TOO_MUCH"),
    ).toMatchObject([
      {
        programAssignmentId: rows[1].programAssignmentId,
        paymentId: plan.parentId,
        actualPaise: -1,
      },
    ]);
  });
});
