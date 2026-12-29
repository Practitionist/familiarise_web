/**
 * A plan cancelled while a session that has ended waits for its verdict leaves
 * that session to the verdict, whoever cancels, on real Postgres: ₹36,000 for
 * 24 sessions, seven held, session 8 just ended, 16 ahead. Every door refunds
 * the 16 ahead (₹24,000) as its preview showed, and the expert's pay waits.
 * Held, the pay is released; not held, the payer gets session 8's ₹1,500 once,
 * with the strike when the expert never came. A ban leaves a void whose verdict
 * is not confirmed the same way.
 */
import { beforeEach, expect, it, vi } from "vitest";
import "./harness-cancel-route";
import "./harness-incident-walk";
vi.mock("../../../lib/email/render", () => ({
  __esModule: true,
  renderEmail: async () => ({ html: "<p>rendered</p>", text: "rendered" }),
}));

import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import prisma from "../../../lib/prisma";
import {
  confirmSessionOutcome,
  overturnSessionOutcome,
} from "../../../lib/backoffice/session-outcomes";
import {
  confirmClosedOutcomes,
  decideSlotOutcome,
  OUTCOME_SLOT_SELECT,
} from "../../../lib/booking/session-outcome-sweep";
import {
  RETRO_SELECT,
  voidForIncident,
} from "../../../lib/booking/platform-incidents";
import { OWED_ALREADY_HELD_PREFIX } from "../../../lib/payments/operations/top-up-record";
import { stampTranchesOnCancel } from "../../../lib/booking/mentorship-cycle";
import { closeCreditReturnWithoutCredit } from "../../../lib/payments/operations/credit-plan-return";
import { openCreditItemsOn } from "../../../lib/payments/operations/partial-credit";
import { applyRefundCascade } from "../../../lib/payments/operations/refund";
import {
  createEarningsFromPayment,
  resolvePaymentForEarnings,
} from "../../../lib/payments/payouts/earnings-service";
import { settleCancelledSessions } from "../../../scripts/appointments/settle-cancelled-sessions";
import { releaseEarningsFromHold } from "../../../scripts/earnings/release-earnings";
import { RefundQuoteChangedSchema } from "../../../schemas/appointments";
import { HOUR_MS } from "./harness";
import { banLearner, sweepOwed } from "./harness-ban";
import {
  hostCancels,
  learnerCancels,
  learnerPreviews,
  staffCancels,
} from "./harness-class-series";
import { refundDoor } from "./harness-edges";
import { incidentOver } from "./harness-incident";
import { payInCredit, planAfter, seedLivePlan } from "./harness-plan-sessions";
import { refundedPaise, refundOnRows } from "./harness-refunds";
import { fileReport, settledRoomWithStay } from "./harness-verdicts";
import { seedUser } from "../seed";

const DAY_MS = 24 * HOUR_MS;
const PRICE = 3_600_000;
const UNIT = 150_000;
/** The 16 sessions ahead. */
const AHEAD = 16 * UNIT;

const SERIALIZABLE = {
  isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
  timeout: 20_000,
};

beforeEach(() => {
  refundDoor.refundBookingPayment.mockReset();
  refundDoor.refundBookingPayment.mockImplementation(
    async (args: { paymentId: string; reason?: string }) => {
      const refund = await refundOnRows(args);
      await prisma.$transaction(
        (tx) =>
          applyRefundCascade(tx, {
            paymentId: args.paymentId,
            refundId: refund.refundId,
            amountPaise: refund.amountRefundedPaise,
            reason: args.reason ?? "refund",
            initiatedByUserId: null,
          }),
        SERIALIZABLE,
      );
      return refund;
    },
  );
});

const hourMark = (ms: number) => new Date(Math.floor(ms / HOUR_MS) * HOUR_MS);

/** The plan with its pay accrued; `eighth` is session 8, which started two to three hours ago for one hour. */
async function endedEighth() {
  const now = Date.now();
  const starts = [
    ...Array.from({ length: 7 }, (_, i) =>
      hourMark(now - (7 - i) * 7 * DAY_MS),
    ),
    hourMark(now - 2 * HOUR_MS),
    ...Array.from({ length: 16 }, (_, i) =>
      hourMark(now + (i + 1) * 7 * DAY_MS),
    ),
  ];
  const plan = await seedLivePlan(starts, PRICE);
  await prisma.payment.update({
    where: { id: plan.paymentId },
    data: { createdAt: new Date(now - 60 * DAY_MS) },
  });
  await prisma.mentorshipPlan.updateMany({
    where: { mentorships: { some: { id: plan.mentorshipId } } },
    data: { durationInMonths: 6 },
  });
  await prisma.appointmentOccurrence.updateMany({
    where: { id: { in: plan.occurrenceIds.slice(0, 7) } },
    data: { completionStatus: "COMPLETED", outcome: "HELD" },
  });
  await prisma.$transaction(async (tx) => {
    const resolved = await resolvePaymentForEarnings(
      { id: plan.paymentId },
      "MENTORSHIP",
      tx,
    );
    await createEarningsFromPayment({
      payment: resolved!.paymentForEarnings,
      appointmentType: resolved!.earningsAppointmentType,
      teamAt: new Date(),
      tx,
    });
  }, SERIALIZABLE);
  return { plan, eighth: plan.occurrenceIds[7] };
}
type Fixture = Awaited<ReturnType<typeof endedEighth>>;

const DOORS: Record<string, (f: Fixture) => Promise<unknown>> = {
  "the learner": async ({ plan }) =>
    expect(
      (await learnerCancels(plan.learner, plan.appointmentId)).status,
    ).toBe(200),
  "the expert": async ({ plan }) =>
    expect(
      await hostCancels(plan.host, plan.appointmentId, {
        expectedRefundPaise: AHEAD,
      }),
    ).toMatchObject({ status: 200 }),
  "a ban of the learner": async ({ plan }) =>
    expect((await banLearner(plan.learner.userId)).failures).toEqual([]),
  "a ban of the expert": async ({ plan }) =>
    expect((await banLearner(plan.host.userId)).failures).toEqual([]),
};

const session = (id: string) =>
  prisma.appointmentOccurrence.findUniqueOrThrow({
    where: { id },
    select: { completionStatus: true, outcome: true, deletedAt: true },
  });

/** The attendance verdict, with `present` in the room from start to end. */
async function judge({ eighth }: Fixture, present: string[]) {
  await settledRoomWithStay(eighth, present, new Date());
  const slot = await prisma.appointmentOccurrence.findUniqueOrThrow({
    where: { id: eighth },
    select: OUTCOME_SLOT_SELECT,
  });
  return decideSlotOutcome(slot, { now: new Date(), outages: [] });
}

/** The report window over the verdict has closed, and the window-close pass runs. */
async function windowCloses(occurrenceId: string) {
  const closed = new Date(Date.now() - 49 * HOUR_MS);
  await prisma.appointmentOccurrence.update({
    where: { id: occurrenceId },
    data: { outcomeAt: closed },
  });
  const run = await confirmClosedOutcomes(new Date(), () => false);
  expect(run.errors).toEqual([]);
}

/** What the expert has been paid out of hold for the plan, once every date has passed. */
async function releasedPay({ plan }: Fixture) {
  await prisma.expertEarnings.updateMany({
    where: { paymentId: plan.paymentId, holdUntilAt: { not: null } },
    data: { holdUntilAt: new Date(Date.now() - HOUR_MS) },
  });
  await releaseEarningsFromHold();
  const rows = await prisma.expertEarnings.findMany({
    where: { paymentId: plan.paymentId },
    select: {
      status: true,
      expertSharePaise: true,
      refundedSharePaise: true,
    },
  });
  return rows
    .filter((r) => r.status === "READY")
    .reduce(
      (sum, r) =>
        sum + Number(r.expertSharePaise) - Number(r.refundedSharePaise),
      0,
    );
}

/** The expert's whole share of the price, before anything is refunded. */
const accruedPay = async ({ plan }: Fixture) =>
  Number(
    (
      await prisma.expertEarnings.aggregate({
        where: { paymentId: plan.paymentId },
        _sum: { expertSharePaise: true },
      })
    )._sum.expertSharePaise ?? 0,
  );

it.each(Object.keys(DOORS))(
  "%s cancels: ₹24,000 goes back as the preview showed, session 8 waits for its verdict and no pay is released",
  async (door) => {
    const f = await endedEighth();
    expect(
      await learnerPreviews(f.plan.learner, f.plan.appointmentId),
    ).toMatchObject({ estimatedRefundPaise: AHEAD, sessionsAwaitingResult: 1 });

    await DOORS[door](f);

    expect(await refundedPaise(f.plan.paymentId)).toBe(AHEAD);
    expect(await session(f.eighth)).toMatchObject({
      completionStatus: "SCHEDULED",
      deletedAt: null,
    });
    expect((await session(f.plan.occurrenceIds[8])).completionStatus).toBe(
      "CANCELLED",
    );
    expect(await releasedPay(f)).toBe(0);
  },
);

it("staff cancel through the platform door under the same rule", async () => {
  const f = await endedEighth();
  const { userId } = await seedUser("ADMIN");
  const door = await staffCancels(userId, f.plan.appointmentId);
  // The door binds a figure for a paid 1:1; without one it answers the ₹24,000 to confirm.
  expect(door).toMatchObject({
    status: 409,
    body: { code: "REFUND_QUOTE_REQUIRED", refundPaise: AHEAD },
  });
  // The answer says how many sessions its figure leaves out, as the preview does.
  expect(RefundQuoteChangedSchema.parse(door.body)).toMatchObject({
    sessionsAwaitingResult: 1,
  });
});

it("a session nobody could judge is named as waiting, and its share stays out of the refund", async () => {
  const f = await endedEighth();
  await prisma.appointmentOccurrence.update({
    where: { id: f.eighth },
    data: { completionStatus: "UNVERIFIED", outcome: "INCONCLUSIVE" },
  });
  expect(
    await learnerPreviews(f.plan.learner, f.plan.appointmentId),
  ).toMatchObject({ estimatedRefundPaise: AHEAD, sessionsAwaitingResult: 1 });
});

it("on a plan paid in credit, neither the proposal nor its confirmation promises a refund a person must size", async () => {
  const f = await endedEighth();
  await payInCredit(f.plan);
  await DOORS["the learner"](f);
  await judge(f, [f.plan.learner.userId]);

  const told = async (workflowId: string) =>
    JSON.stringify(
      await prisma.notificationOutbox.findMany({
        where: {
          entityRef: `appointment:${f.plan.appointmentId}`,
          workflowId,
          recipients: { has: f.plan.learner.userId },
        },
        select: { payload: true },
      }),
    );
  const proposed = await told("session-outcome-proposed");
  expect(proposed).toContain("our team reviews the credit return");
  expect(proposed).not.toMatch(/refund/);

  await windowCloses(f.eighth);
  await confirmClosedOutcomes(new Date(), () => false);
  const confirmed = JSON.stringify(
    await prisma.notificationOutbox.findMany({
      where: {
        entityRef: `appointment:${f.plan.appointmentId}`,
        recipients: { has: f.plan.learner.userId },
        payload: { path: ["title"], string_contains: "is confirmed" },
      },
      select: { payload: true },
    }),
  );
  expect(confirmed).toContain("our team reviews the credit return");
  expect(confirmed).not.toMatch(/refund/);
});

it.each(["the expert", "a ban of the expert"])(
  "%s cancels and session 8 was held: nothing more is refunded and the expert is paid for eight sessions",
  async (door) => {
    const f = await endedEighth();
    const accrued = await accruedPay(f);
    await DOORS[door](f);

    expect(
      await judge(f, [f.plan.host.userId, f.plan.learner.userId]),
    ).toMatchObject({ to: "COMPLETED", moved: true });

    expect(await refundedPaise(f.plan.paymentId)).toBe(AHEAD);
    expect(await releasedPay(f)).toBe(accrued / 3);
  },
);

it("the learner cancels and the expert never came: session 8's ₹1,500 goes back once its verdict is confirmed, with one strike", async () => {
  const f = await endedEighth();
  const accrued = await accruedPay(f);
  await DOORS["the learner"](f);

  expect(await judge(f, [f.plan.learner.userId])).toMatchObject({
    to: "VOIDED",
    verdict: { outcome: "HOST_ABSENT" },
  });
  // Proposed, not final: no money moves, the pay waits, and the settlement leaves the void alone.
  await settleCancelledSessions();
  expect(await refundedPaise(f.plan.paymentId)).toBe(AHEAD);
  expect(await releasedPay(f)).toBe(0);

  await windowCloses(f.eighth);
  await confirmClosedOutcomes(new Date(), () => false);
  await settleCancelledSessions();
  await sweepOwed(f.plan.paymentId);

  expect(await refundedPaise(f.plan.paymentId)).toBe(AHEAD + UNIT);
  expect(await planAfter(f.plan)).toMatchObject({
    extendedDays: 0,
    strikes: ["EXPERT_NO_SHOW"],
  });
  expect(await releasedPay(f)).toBe((accrued * 7) / 24);
});

it("the learner hears the proposal, and their report confirms it early, though the cancel released their seat", async () => {
  const f = await endedEighth();
  await DOORS["the learner"](f);
  await judge(f, [f.plan.learner.userId]);

  expect(
    await prisma.emailOutbox.count({
      where: {
        entityRef: `appointment:${f.plan.appointmentId}`,
        emailType: "SESSION_OUTCOME_PROPOSED",
        deliveryUserId: f.plan.learner.userId,
      },
    }),
  ).toBe(1);
  await fileReport(
    f.plan.learner.userId,
    { appointmentId: f.plan.appointmentId, occurrenceId: f.eighth },
    "provider_no_show",
    new Date(),
  );
  await confirmClosedOutcomes(new Date(), () => false);

  expect(await refundedPaise(f.plan.paymentId)).toBe(AHEAD + UNIT);
});

it("the learner's own absence, disputed after their cancel, is not confirmed over them", async () => {
  const f = await endedEighth();
  await DOORS["the learner"](f);
  await judge(f, [f.plan.host.userId]);
  await fileReport(
    f.plan.learner.userId,
    { appointmentId: f.plan.appointmentId, occurrenceId: f.eighth },
    "attendee_attended",
    new Date(Date.now() - 50 * HOUR_MS),
  );
  // Answered inside the window: the session ended before it, and the verdict is two days old.
  await prisma.supportCase.updateMany({
    where: { appointmentOccurrenceId: f.eighth },
    data: { flowReasonAt: new Date(Date.now() - 30 * 60_000) },
  });
  await prisma.appointmentOccurrence.update({
    where: { id: f.eighth },
    data: { outcomeAt: new Date(Date.now() - 48 * HOUR_MS - 60_000 + HOUR_MS) },
  });
  await confirmClosedOutcomes(new Date(Date.now() + 2 * HOUR_MS), () => false);

  expect(
    await prisma.appointmentOccurrence.findUniqueOrThrow({
      where: { id: f.eighth },
      select: { outcome: true, outcomeConfirmedAt: true },
    }),
  ).toMatchObject({ outcome: "LEARNER_ABSENT", outcomeConfirmedAt: null });
  expect(await releasedPay(f)).toBe(0);
});

/** A declared incident decides session 8; it is removed at once, because every plan here ends its session 8 in the same hour. */
async function incidentCovers({ plan, eighth }: Fixture) {
  const occ = await prisma.appointmentOccurrence.findUniqueOrThrow({
    where: { id: eighth },
    select: RETRO_SELECT,
  });
  const { id } = await incidentOver(occ.startsAt, plan.host.userId);
  const decided = await voidForIncident(occ, id, new Date());
  await prisma.incidentRemedy.deleteMany({ where: { incidentId: id } });
  await prisma.platformIncident.delete({ where: { id } });
  return decided;
}

/** Session 8 judged against someone, or parked, after the cancel; then each way it can be found not held. */
const operatorOf = async () => (await seedUser("ADMIN")).userId;
const FOUND_NOT_HELD: Record<string, (f: Fixture) => Promise<unknown>> = {
  "the attendance verdict names an outage": async (f) => {
    const slot = await prisma.appointmentOccurrence.findUniqueOrThrow({
      where: { id: f.eighth },
      select: OUTCOME_SLOT_SELECT,
    });
    await decideSlotOutcome(slot, {
      now: new Date(),
      outages: [
        { source: "incident", startsAt: slot.startsAt, endsAt: slot.endsAt },
      ],
    });
  },
  "a cut-short verdict is confirmed at its window's close": async (f) => {
    await prisma.appointmentOccurrence.update({
      where: { id: f.eighth },
      data: {
        completionStatus: "VOIDED",
        outcome: "CUT_SHORT",
        voidedAt: new Date(),
        outcomeAt: new Date(),
      },
    });
    const confirmed = await prisma.$transaction((tx) =>
      confirmSessionOutcome(tx, {
        occurrenceId: f.eighth,
        outcome: "CUT_SHORT",
      }),
    );
    await confirmed.afterCommit?.();
  },
  "an operator rules a parked session cut short": async (f) => {
    await prisma.appointmentOccurrence.update({
      where: { id: f.eighth },
      data: { completionStatus: "UNVERIFIED", outcome: "INCONCLUSIVE" },
    });
    await overturnSessionOutcome({
      occurrenceId: f.eighth,
      outcome: "CUT_SHORT",
      actorUserId: await operatorOf(),
    });
  },
  "an operator rules a proposed absence an outage": async (f) => {
    await judge(f, [f.plan.learner.userId]);
    await overturnSessionOutcome({
      occurrenceId: f.eighth,
      outcome: "PLATFORM_OUTAGE",
      actorUserId: await operatorOf(),
    });
  },
  "a declared incident covers it": async (f) => {
    expect(await incidentCovers(f)).toMatchObject({ outcome: "voided" });
  },
};

it.each(
  Object.keys(FOUND_NOT_HELD).flatMap((how) =>
    ["the learner", "the expert"].map((who) => [who, how] as const),
  ),
)(
  "%s cancels, then %s: ₹1,500 goes back once, and a later settlement adds nothing",
  async (who, how) => {
    const f = await endedEighth();
    await DOORS[who](f);

    await FOUND_NOT_HELD[how](f);
    await sweepOwed(f.plan.paymentId);
    await sweepOwed(f.plan.paymentId);
    await settleCancelledSessions();

    expect(await refundedPaise(f.plan.paymentId)).toBe(AHEAD + UNIT);
  },
);

/** The expert missed session 8 and the verdict waits for its confirmation when the ban comes. */
async function bannedOverOpenVoid(): Promise<Fixture> {
  const f = await endedEighth();
  await judge(f, [f.plan.learner.userId]);
  await DOORS["a ban of the learner"](f);
  expect(await refundedPaise(f.plan.paymentId)).toBe(AHEAD);
  return f;
}

it("a ban leaves a void whose verdict is unconfirmed: confirmed, its ₹1,500 goes back; overturned to held, nothing does", async () => {
  const confirmed = await bannedOverOpenVoid();
  await windowCloses(confirmed.eighth);
  expect(await refundedPaise(confirmed.plan.paymentId)).toBe(AHEAD + UNIT);

  const held = await bannedOverOpenVoid();
  const accrued = await accruedPay(held);
  await overturnSessionOutcome({
    occurrenceId: held.eighth,
    outcome: "HELD",
    actorUserId: await operatorOf(),
  });
  expect(await refundedPaise(held.plan.paymentId)).toBe(AHEAD);
  expect(await releasedPay(held)).toBe(accrued / 3);
});

it("a ban leaves an unconfirmed void that a declared incident then covers, and its ₹1,500 goes back once", async () => {
  const f = await bannedOverOpenVoid();
  expect(await incidentCovers(f)).toMatchObject({ outcome: "relabelled" });
  await sweepOwed(f.plan.paymentId);

  expect(await refundedPaise(f.plan.paymentId)).toBe(AHEAD + UNIT);
});

it("a plan paid in credit: session 8 found not held after the credit came back holds the pay until a person answers it", async () => {
  const f = await endedEighth();
  const { paymentId } = f.plan;
  await payInCredit(f.plan);
  await DOORS["the learner"](f);
  // A person returned the sixteen sessions' credit, which dated what the plan keeps.
  await prisma.refund.create({
    data: {
      paymentId,
      amountPaise: BigInt(0),
      status: "SUCCEEDED",
      refundId: `credits_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      endsSeat: false,
      metadata: { source: "free-credit-partial", sessions: 16 },
    },
  });
  await prisma.$transaction((tx) =>
    stampTranchesOnCancel(tx, { paymentId, now: new Date() }),
  );
  expect(await openCreditItemsOn(prisma, [paymentId])).toEqual([]);

  await FOUND_NOT_HELD["an operator rules a parked session cut short"](f);

  expect(await openCreditItemsOn(prisma, [paymentId])).toHaveLength(1);
  expect(await releasedPay(f)).toBe(0);
  const { userId } = await seedUser("ADMIN");
  await prisma.$transaction((tx) =>
    closeCreditReturnWithoutCredit(tx, {
      paymentId,
      initiatedByUserId: userId,
      reason: "database tier",
    }),
  );
  expect(await releasedPay(f)).toBeGreaterThan(0);
});

it("one session's credit given back answers the plan's own older item first, so the session's still waits", async () => {
  const f = await endedEighth();
  const { paymentId } = f.plan;
  await payInCredit(f.plan);
  await DOORS["the learner"](f);
  await FOUND_NOT_HELD["an operator rules a parked session cut short"](f);
  expect(await openCreditItemsOn(prisma, [paymentId])).toHaveLength(1);

  await prisma.refund.create({
    data: {
      paymentId,
      amountPaise: BigInt(0),
      status: "SUCCEEDED",
      refundId: `credits_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      endsSeat: false,
      metadata: { source: "free-credit-partial", sessions: 1 },
    },
  });

  expect(await openCreditItemsOn(prisma, [paymentId])).toHaveLength(1);
});

const topUpsOn = ({ plan }: Fixture) =>
  prisma.systemEvent.count({
    where: {
      correlationId: {
        startsWith: `${OWED_ALREADY_HELD_PREFIX}${plan.paymentId}:`,
      },
    },
  });

/** The expert cancelled, and the bank could not take the ₹24,000 yet: its refund still owns the payment. */
async function cancelStillOwed(): Promise<Fixture> {
  const f = await endedEighth();
  const down = new Error("the bank is down");
  refundDoor.refundBookingPayment
    .mockRejectedValueOnce(down)
    .mockRejectedValueOnce(down);
  await DOORS["the expert"](f);
  expect(await refundedPaise(f.plan.paymentId)).toBe(0);
  return f;
}
const bankTakesIt = async ({ plan }: Fixture) => {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await prisma.payment.update({
      where: { id: plan.paymentId },
      data: { refundOwedNextAt: null },
    });
    await sweepOwed(plan.paymentId);
  }
};
const verdictOf = ({ eighth }: Fixture) =>
  prisma.appointmentOccurrence.findUniqueOrThrow({
    where: { id: eighth },
    select: { completionStatus: true, outcome: true, outcomeConfirmedAt: true },
  });

it("while the ₹24,000 is being sent, session 8's confirmation waits and then its ₹1,500 is paid by itself, once", async () => {
  const f = await cancelStillOwed();
  await judge(f, [f.plan.learner.userId]);

  await windowCloses(f.eighth);
  expect(await verdictOf(f)).toMatchObject({ outcomeConfirmedAt: null });
  expect(await refundedPaise(f.plan.paymentId)).toBe(0);
  expect((await planAfter(f.plan)).strikes).toEqual(["EXPERT_CANCEL"]);

  await bankTakesIt(f);
  expect(await refundedPaise(f.plan.paymentId)).toBe(AHEAD);
  for (let pass = 0; pass < 2; pass += 1) {
    await confirmClosedOutcomes(new Date(), () => false);
    await sweepOwed(f.plan.paymentId);
  }

  expect(await refundedPaise(f.plan.paymentId)).toBe(AHEAD + UNIT);
  expect(await topUpsOn(f)).toBe(0);
});

it("a person who rules session 8 while the ₹24,000 is being sent is told to try again, with nothing written", async () => {
  const f = await cancelStillOwed();
  await judge(f, [f.plan.learner.userId]);
  const before = await verdictOf(f);
  const rule = async () =>
    overturnSessionOutcome({
      occurrenceId: f.eighth,
      outcome: "PLATFORM_OUTAGE",
      actorUserId: await operatorOf(),
    });

  await expect(rule()).rejects.toMatchObject({
    httpStatus: 409,
    userMessage: expect.stringMatching(/try again in a few minutes/i),
  });
  expect(await verdictOf(f)).toEqual(before);
  expect(await topUpsOn(f)).toBe(0);

  await bankTakesIt(f);
  await rule();
  await sweepOwed(f.plan.paymentId);
  expect(await refundedPaise(f.plan.paymentId)).toBe(AHEAD + UNIT);
});

it("a cancel and the confirmation of a void at the same moment owe session 8 once, whichever wins", async () => {
  for (const first of ["cancel", "confirm"]) {
    const f = await endedEighth();
    await judge(f, [f.plan.learner.userId]);
    await prisma.appointmentOccurrence.update({
      where: { id: f.eighth },
      data: { outcomeAt: new Date(Date.now() - 49 * HOUR_MS) },
    });
    const steps = [
      () => banLearner(f.plan.learner.userId),
      () => confirmClosedOutcomes(new Date(), () => false),
    ];
    if (first === "confirm") steps.reverse();
    await Promise.all(steps.map((step) => step()));
    // A plan that moved under the confirmation, or a ban refused under it, is tried again.
    await banLearner(f.plan.learner.userId);
    await confirmClosedOutcomes(new Date(), () => false);
    await sweepOwed(f.plan.paymentId);

    // Confirmed while the ban's own refund still owned the payment, it waited: the next pass owes it, and no one pays by hand.
    await confirmClosedOutcomes(new Date(), () => false);
    await sweepOwed(f.plan.paymentId);
    expect(await refundedPaise(f.plan.paymentId)).toBe(AHEAD + UNIT);
    expect(await topUpsOn(f)).toBe(0);
  }
});
