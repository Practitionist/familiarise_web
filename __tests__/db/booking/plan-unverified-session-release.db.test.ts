/**
 * A plan session parked UNVERIFIED does not date its tranche, on real
 * Postgres. The outcome sweep parks a past session with no room (OFFLINE) and
 * the completion pass leaves its week undated, so the release run cannot pay
 * it. Ruled held, the week is dated a full hold from the session's end, not
 * from the ruling, and releases once that passes; ruled expert absent, it
 * stays undated. A cancel dates the parked week, and the release run still
 * holds it while the session waits for a person. A held session voided or
 * sent back unverified before release re-dates the weeks from the sessions
 * still held, so no week releases on the voided session's clock.
 */
import type { OccurrenceOutcome } from "@prisma/client";
import prisma from "../../../lib/prisma";
import {
  decideSlotOutcome,
  OUTCOME_SLOT_SELECT,
} from "../../../lib/booking/session-outcome-sweep";
import {
  settleSubscriptionCycleWithNotice,
  stampTranchesOnCancel,
} from "../../../lib/booking/subscription-cycle";
import { setSessionOutcome } from "../../../lib/backoffice/session-outcomes";
import { releaseEarningsFromHold } from "../../../scripts/earnings/release-earnings";
import { PAYOUT_CONSTANTS } from "../../../lib/payments/payouts/constants";
import {
  HOUR_MS,
  seedConsultee,
  seedHost,
  seedPaidSubscription,
} from "./harness";
import { declareOver } from "./harness-incident";

const DAY_MS = 24 * HOUR_MS;

/** A live plan of two weekly sessions: the first ended three days ago with no room on record, the second next week. */
async function seedPlanWithRoomlessSession() {
  const host = await seedHost();
  const buyer = await seedConsultee();
  const periodStart = new Date(Date.now() - 10 * DAY_MS);
  const { mentorshipId, appointmentId } = await seedPaidSubscription(
    host,
    buyer,
    periodStart,
    { sessionsPerWeek: 1, totalSessions: 2 },
  );
  await prisma.mentorship.update({
    where: { id: mentorshipId },
    data: { status: "APPROVED" },
  });
  const payment = await prisma.payment.findFirstOrThrow({
    where: { appointmentId },
    select: { id: true },
  });
  const session = (ordinal: number, startsAt: Date) =>
    prisma.appointmentOccurrence.create({
      data: {
        appointmentId,
        ordinal,
        startsAt,
        endsAt: new Date(startsAt.getTime() + HOUR_MS),
        isTentative: false,
        expertProfileId: host.expertProfileId,
        completionStatus: "SCHEDULED",
      },
      select: { id: true, endsAt: true },
    });
  const past = await session(1, new Date(Date.now() - 3 * DAY_MS));
  await session(2, new Date(Date.now() + 4 * DAY_MS));
  for (const cycleOrdinal of [0, 1]) {
    await prisma.expertEarnings.create({
      data: {
        expertProfileId: host.expertProfileId,
        paymentId: payment.id,
        grossAmountPaise: BigInt(200_000),
        platformFeePaise: BigInt(40_000),
        expertSharePaise: BigInt(160_000),
        cycleOrdinal,
        status: "PENDING",
        holdUntilAt: null,
      },
    });
  }
  return {
    appointmentId,
    paymentId: payment.id,
    sessionId: past.id,
    sessionEndsAt: past.endsAt,
  };
}

const firstTranche = (paymentId: string) =>
  prisma.expertEarnings.findFirstOrThrow({
    where: { paymentId, cycleOrdinal: 0 },
    select: { id: true, status: true, holdUntilAt: true },
  });

it.each<[string, OccurrenceOutcome, { dated: boolean; status: string }]>([
  [
    "ruled held, it is dated from the session's end and releases",
    "HELD",
    { dated: true, status: "READY" },
  ],
  [
    "ruled expert absent, it stays undated",
    "HOST_ABSENT",
    { dated: false, status: "PENDING" },
  ],
])(
  "a week whose session is parked UNVERIFIED stays undated until a person rules; %s",
  async (_case, outcome, after) => {
    const plan = await seedPlanWithRoomlessSession();
    const slot = await prisma.appointmentOccurrence.findUniqueOrThrow({
      where: { id: plan.sessionId },
      select: OUTCOME_SLOT_SELECT,
    });
    expect(
      await decideSlotOutcome(slot, { now: new Date(), outages: [] }),
    ).toMatchObject({ kind: "written", to: "UNVERIFIED", moved: true });
    await prisma.$transaction((tx) =>
      settleSubscriptionCycleWithNotice(tx, {
        appointmentId: plan.appointmentId,
        now: new Date(),
      }),
    );
    expect((await firstTranche(plan.paymentId)).holdUntilAt).toBeNull();
    await releaseEarningsFromHold();
    expect((await firstTranche(plan.paymentId)).status).toBe("PENDING");

    const operator = await seedConsultee();
    const ruledAt = new Date();
    await prisma.$transaction((tx) =>
      setSessionOutcome(tx, {
        occurrenceId: plan.sessionId,
        outcome,
        actorUserId: operator.userId,
        now: ruledAt,
      }),
    );
    const ruled = await firstTranche(plan.paymentId);
    // The plan hold and a new expert's extra days, from the session's end three days before the ruling.
    const datedFromSessionEnd =
      ruled.holdUntilAt?.getTime() ===
      plan.sessionEndsAt.getTime() +
        (PAYOUT_CONSTANTS.HOLD_PERIOD_HOURS.MENTORSHIP * HOUR_MS +
          PAYOUT_CONSTANTS.NEW_EXPERT_EXTRA_HOLD_DAYS * DAY_MS);
    // Let any date pass, so only an undated week can stay pending.
    await prisma.expertEarnings.updateMany({
      where: { id: ruled.id, holdUntilAt: { not: null } },
      data: { holdUntilAt: new Date(Date.now() - HOUR_MS) },
    });
    await releaseEarningsFromHold();

    const settled = await firstTranche(plan.paymentId);
    expect({ dated: datedFromSessionEnd, status: settled.status }).toEqual(
      after,
    );
  },
);

it("a cancel dates a week whose session is parked UNVERIFIED, and the release run still holds it until a person rules held", async () => {
  const plan = await seedPlanWithRoomlessSession();
  const slot = await prisma.appointmentOccurrence.findUniqueOrThrow({
    where: { id: plan.sessionId },
    select: OUTCOME_SLOT_SELECT,
  });
  await decideSlotOutcome(slot, { now: new Date(), outages: [] });

  // Every cancel door stamps the plan's unreleased weeks so the kept value can still be paid.
  await prisma.$transaction((tx) =>
    stampTranchesOnCancel(tx, { paymentId: plan.paymentId, now: new Date() }),
  );
  const dated = await firstTranche(plan.paymentId);
  // Its date has passed; the session still waits for a person.
  await prisma.expertEarnings.update({
    where: { id: dated.id },
    data: { holdUntilAt: new Date(Date.now() - HOUR_MS) },
  });
  await releaseEarningsFromHold();
  const held = await firstTranche(plan.paymentId);

  const operator = await seedConsultee();
  await prisma.$transaction((tx) =>
    setSessionOutcome(tx, {
      occurrenceId: plan.sessionId,
      outcome: "HELD",
      actorUserId: operator.userId,
    }),
  );
  await releaseEarningsFromHold();

  expect({
    datedByCancel: dated.holdUntilAt !== null,
    whileParked: held.status,
    afterRuling: (await firstTranche(plan.paymentId)).status,
  }).toEqual({
    datedByCancel: true,
    whileParked: "PENDING",
    afterRuling: "READY",
  });
});

/** The plan hold and a new expert's extra days. */
const PLAN_HOLD_MS =
  PAYOUT_CONSTANTS.HOLD_PERIOD_HOURS.MENTORSHIP * HOUR_MS +
  PAYOUT_CONSTANTS.NEW_EXPERT_EXTRA_HOLD_DAYS * DAY_MS;

/**
 * A live two-week plan, one session a week, both ruled held: Sunday's session
 * dates week one and Monday's week two. Sunday's hold has just passed and
 * Monday's has two hours to run.
 */
async function seedTwoHeldWeeks() {
  const host = await seedHost();
  const buyer = await seedConsultee();
  const { mentorshipId, appointmentId } = await seedPaidSubscription(
    host,
    buyer,
    new Date(Date.now() - PLAN_HOLD_MS - 10 * DAY_MS),
    { sessionsPerWeek: 1, totalSessions: 2 },
  );
  await prisma.mentorship.update({
    where: { id: mentorshipId },
    data: { status: "APPROVED" },
  });
  const payment = await prisma.payment.findFirstOrThrow({
    where: { appointmentId },
    select: { id: true },
  });
  for (const cycleOrdinal of [0, 1]) {
    await prisma.expertEarnings.create({
      data: {
        expertProfileId: host.expertProfileId,
        paymentId: payment.id,
        grossAmountPaise: BigInt(125_000),
        platformFeePaise: BigInt(25_000),
        expertSharePaise: BigInt(100_000),
        cycleOrdinal,
        status: "PENDING",
        holdUntilAt: null,
      },
    });
  }
  const operator = await seedConsultee();
  const held = async (ordinal: number, endsAt: Date) => {
    const { id } = await prisma.appointmentOccurrence.create({
      data: {
        appointmentId,
        ordinal,
        startsAt: new Date(endsAt.getTime() - HOUR_MS),
        endsAt,
        isTentative: false,
        expertProfileId: host.expertProfileId,
        completionStatus: "SCHEDULED",
      },
      select: { id: true },
    });
    const slot = await prisma.appointmentOccurrence.findUniqueOrThrow({
      where: { id },
      select: OUTCOME_SLOT_SELECT,
    });
    expect(
      await decideSlotOutcome(slot, { now: new Date(), outages: [] }),
    ).toMatchObject({ kind: "written", to: "UNVERIFIED", moved: true });
    await prisma.$transaction((tx) =>
      setSessionOutcome(tx, {
        occurrenceId: id,
        outcome: "HELD",
        actorUserId: operator.userId,
      }),
    );
    return id;
  };
  const mondayEndsAt = new Date(Date.now() - PLAN_HOLD_MS + 2 * HOUR_MS);
  const sundayEndsAt = new Date(mondayEndsAt.getTime() - DAY_MS);
  const sunday = await held(1, sundayEndsAt);
  await held(2, mondayEndsAt);
  return {
    paymentId: payment.id,
    operator,
    sunday,
    sundayStartsAt: new Date(sundayEndsAt.getTime() - HOUR_MS),
    mondayEndsAt,
  };
}

type HeldWeeks = Awaited<ReturnType<typeof seedTwoHeldWeeks>>;

/** The ops outcome door giving Sunday's session `outcome`. */
const ruled = (outcome: OccurrenceOutcome) => (plan: HeldWeeks) =>
  prisma.$transaction((tx) =>
    setSessionOutcome(tx, {
      occurrenceId: plan.sunday,
      outcome,
      actorUserId: plan.operator.userId,
    }),
  );

const weeks = async (paymentId: string) =>
  (
    await prisma.expertEarnings.findMany({
      where: { paymentId },
      orderBy: { cycleOrdinal: "asc" },
      select: { status: true, holdUntilAt: true },
    })
  ).map((w) => ({ status: w.status, holdUntilAt: w.holdUntilAt?.getTime() }));

it.each<[string, (plan: HeldWeeks) => Promise<unknown>]>([
  ["voided as a platform outage by an operator", ruled("PLATFORM_OUTAGE")],
  ["sent back unverified as nobody joined", ruled("NOBODY_JOINED")],
  [
    "voided by a declared incident",
    async (plan) => {
      const id = await declareOver(plan.sundayStartsAt, plan.operator.userId);
      // Stamped enumerated as the settle job does, so its window holds no later payment.
      await prisma.platformIncident.update({
        where: { id },
        data: { enumeratedAt: new Date() },
      });
    },
  ],
])(
  "Sunday's held session %s before release: week one is dated from Monday's session, week two waits, and nothing releases on Sunday's clock",
  async (_case, voidSunday) => {
    const plan = await seedTwoHeldWeeks();
    await voidSunday(plan);
    await releaseEarningsFromHold();

    expect(await weeks(plan.paymentId)).toEqual([
      {
        status: "PENDING",
        holdUntilAt: plan.mondayEndsAt.getTime() + PLAN_HOLD_MS,
      },
      { status: "PENDING", holdUntilAt: undefined },
    ]);
  },
);

it("a week released before Sunday's session is voided keeps its date", async () => {
  const plan = await seedTwoHeldWeeks();
  await releaseEarningsFromHold();
  const [released] = await weeks(plan.paymentId);
  await ruled("PLATFORM_OUTAGE")(plan);

  expect(await weeks(plan.paymentId)).toEqual([
    released,
    { status: "PENDING", holdUntilAt: undefined },
  ]);
  expect(released.status).toBe("READY");
});
