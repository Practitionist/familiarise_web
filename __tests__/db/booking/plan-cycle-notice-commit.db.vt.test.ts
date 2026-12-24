/** The verdict that closes a plan's cycle commits the hold dates, the learner's bell and the required email with it, on real Postgres. */
import { afterEach, expect, it, vi } from "vitest";
import "./harness-cancel-route.vt";
import "./harness-incident-walk.vt";
vi.mock("../../../lib/email/render", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).markupEmailMock(),
);
vi.mock("../../../lib/email/deliver", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).stageFaultMock(),
);
// Nothing is attempted after a commit, as if the worker stopped there.
vi.mock("../../../lib/novu/stage-then-attempt", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).noFlushMock(),
);
vi.mock("../../../lib/booking/transitions", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).pausingTransitionsMock(),
);
// The sweep's own run leaves another suite's past session undecided rather than asking Stream.
vi.mock("../../../lib/booking/session-outcome-sweep", async () => ({
  ...(await vi.importActual<
    typeof import("../../../lib/booking/session-outcome-sweep")
  >("../../../lib/booking/session-outcome-sweep")),
  decideSlotOutcome: vi.fn(async function () {
    return {
      kind: "deferred",
      reason: "attendance-unsettled",
    };
  }),
  alertStaleNeedsHuman: vi.fn(async () => undefined),
}));
import prisma from "../../../lib/prisma";
import { deriveTransactionId } from "../../../lib/novu/outbox";
import { autoCompleteAppointments } from "../../../scripts/appointments/auto-complete-appointments";
import {
  gate,
  HOUR_MS,
  seedApprovedPlan,
  seedConsultee,
  seedHost,
  seedOneToOne,
} from "./harness";
import { occurrenceWritePauses } from "./harness-edges.vt";
import {
  bellRows,
  EMAIL_FAULTS,
  emailRows,
  expectEmailCommitsWithChange,
  requiredFor,
  seedFundingOrg,
} from "./harness-email-commit.vt";
import { learnerCancels } from "./harness-class-series.vt";
import { watchLockRefusals } from "./harness-lock-refusals.vt";
import { largestTransactionOf, trancheLockOrder } from "./harness-statements";
import { noRefundPolicy } from "./harness-plans";
import { settledRoomWithStay } from "./harness-verdicts";
import { declareOver, incidentOver } from "./harness-incident";
import {
  RETRO_SELECT,
  voidForIncident,
} from "../../../lib/booking/platform-incidents";
import { setSessionOutcome } from "../../../lib/backoffice/session-outcomes";

const sweepModule = await vi.importActual<
  typeof import("../../../lib/booking/session-outcome-sweep")
>("../../../lib/booking/session-outcome-sweep");

const DAY_MS = 24 * HOUR_MS;

afterEach(() => {
  occurrenceWritePauses.before = { to: null, pause: null };
  occurrenceWritePauses.after = { to: null, pause: null };
});

/**
 * A weekly plan whose first session ended three hours ago in a room both sides
 * held, with nothing else placed: its verdict closes the cycle while
 * `totalSessions` leaves more owed. An `organizationId` funds the booking and
 * holds an undated organisation earnings row on its payment.
 */
async function seedClosingPlan(
  shape: {
    totalSessions?: number;
    organizationId?: string;
    room?: boolean;
  } = {},
) {
  const plan = await seedApprovedPlan(new Date(Date.now() - 10 * DAY_MS), {
    totalSessions: shape.totalSessions ?? 2,
  });
  const past = await plan.session(1, new Date(Date.now() - 4 * HOUR_MS));
  // Both sides held it, and the room's record is stored, so no Stream read is made; with no room it is parked.
  if (shape.room !== false) {
    await settledRoomWithStay(
      past.id,
      [plan.host.userId, plan.buyer.userId],
      past.endsAt,
    );
  }
  let orgRowId: string | null = null;
  if (shape.organizationId) {
    await prisma.appointment.update({
      where: { id: plan.appointmentId },
      data: { organizationId: shape.organizationId },
    });
    ({ id: orgRowId } = await prisma.organizationEarnings.create({
      data: {
        organizationId: shape.organizationId,
        paymentId: plan.paymentId,
        grossAmountPaise: BigInt(400_000),
        platformFeePaise: BigInt(80_000),
        orgSharePaise: BigInt(40_000),
        expertSharePaise: BigInt(280_000),
        status: "PENDING",
        holdUntilAt: null,
      },
      select: { id: true },
    }));
  }
  return { ...plan, occurrenceId: past.id, orgRowId };
}
type ClosingPlan = Awaited<ReturnType<typeof seedClosingPlan>>;

const readSlot = (occurrenceId: string) =>
  prisma.appointmentOccurrence.findUniqueOrThrow({
    where: { id: occurrenceId },
    select: sweepModule.OUTCOME_SLOT_SELECT,
  });

/** The outcome sweep deciding the session, from a fresh read of its row each run. */
const sweep = (occurrenceId: string) => async () =>
  sweepModule.decideSlotOutcome(await readSlot(occurrenceId), {
    now: new Date(),
    outages: [],
  });

const firstWeek = (plan: ClosingPlan) =>
  prisma.expertEarnings.findFirstOrThrow({
    where: { paymentId: plan.paymentId, cycleOrdinal: 0 },
    select: { holdUntilAt: true },
  });

/** The session's status and whether the week it matures is dated, read together. */
const verdictAndWeek = (plan: ClosingPlan) => async () => {
  const [session, week] = await Promise.all([
    prisma.appointmentOccurrence.findUniqueOrThrow({
      where: { id: plan.occurrenceId },
      select: { completionStatus: true },
    }),
    firstWeek(plan),
  ]);
  return `${session.completionStatus} ${week.holdUntilAt ? "dated" : "undated"}`;
};

const renewedRows = (plan: ClosingPlan) => () =>
  emailRows("SUBSCRIPTION_RENEWED", `subscription:${plan.mentorshipId}`);
const renewedBells = (plan: ClosingPlan) =>
  bellRows("subscription-renewed", [plan.buyer.userId]);

const movedOnce = (outcome: unknown) =>
  expect(outcome).toMatchObject({ kind: "written", moved: true });
const movesNothing = (outcome: Promise<unknown>) =>
  expect(outcome).resolves.toMatchObject({ kind: "written", moved: false });
const deferredUnrendered = (outcome: Promise<unknown>) =>
  expect(outcome).resolves.toEqual({
    kind: "deferred",
    reason: "notices-unprepared",
  });

it("a verdict that closes the cycle commits the week's date, the learner's bell and required email with it, so a crash after the commit loses none", async () => {
  const plan = await seedClosingPlan();

  expect(await sweep(plan.occurrenceId)()).toMatchObject({
    kind: "written",
    to: "COMPLETED",
    moved: true,
  });

  const email = await prisma.emailOutbox.findFirstOrThrow({
    where: {
      emailType: "SUBSCRIPTION_RENEWED",
      entityRef: `subscription:${plan.mentorshipId}`,
    },
    select: {
      status: true,
      deliveryUserId: true,
      deliveryCategory: true,
      htmlBody: true,
    },
  });
  expect(email).toMatchObject({
    status: "PENDING",
    deliveryUserId: plan.buyer.userId,
    deliveryCategory: null,
  });
  expect(email.htmlBody).not.toMatch(/unsubscribe/i);
  expect(
    await prisma.notificationOutbox.findMany({
      where: {
        workflowId: "subscription-renewed",
        recipients: { has: plan.buyer.userId },
      },
      select: { transactionId: true },
    }),
  ).toEqual([
    {
      transactionId: deriveTransactionId(
        "subscription-renewed",
        plan.buyer.userId,
        {},
        `sub:${plan.mentorshipId}:cycle:2`,
      ),
    },
  ]);
  expect(await verdictAndWeek(plan)()).toBe("COMPLETED dated");
});

it.each(EMAIL_FAULTS)(
  "a failed email %s rolls back the verdict, the week's date and the bell; the retry writes each once",
  async (fault) => {
    const plan = await seedClosingPlan();
    await expectEmailCommitsWithChange(
      {
        emailType: "SUBSCRIPTION_RENEWED",
        run: sweep(plan.occurrenceId),
        status: verdictAndWeek(plan),
        before: "SCHEDULED undated",
        after: "COMPLETED dated",
        rows: renewedRows(plan),
        expected: requiredFor([plan.buyer.userId]),
        bells: renewedBells(plan),
        // A template that throws defers the session, reported once per run and escalated past the bound.
        failed: fault === "render" ? deferredUnrendered : undefined,
        retried: movedOnce,
        again: movesNothing,
      },
      fault,
    );
    expect(await renewedBells(plan)()).toBe(1);
  },
);

it("a re-run of the verdict and the sweep's next run settle no second cycle and stage no second email", async () => {
  const plan = await seedClosingPlan();
  const stale = await readSlot(plan.occurrenceId);
  const ctx = () => ({ now: new Date(), outages: [] });
  await sweepModule.decideSlotOutcome(stale, ctx());
  const dated = (await firstWeek(plan)).holdUntilAt;

  expect(await sweepModule.decideSlotOutcome(stale, ctx())).toMatchObject({
    moved: false,
  });
  await autoCompleteAppointments({ startedAt: Date.now() });

  expect(await renewedRows(plan)()).toEqual(requiredFor([plan.buyer.userId]));
  expect(await renewedBells(plan)()).toBe(1);
  expect(dated).not.toBeNull();
  expect((await firstWeek(plan)).holdUntilAt).toEqual(dated);
});

it("an organisation-funded plan emails its learner alone, as required mail; the organisation's row is dated by the verdict that matures the last week", async () => {
  const org = await seedFundingOrg();
  const owner = await seedConsultee();
  await prisma.orgMembership.create({
    data: { userId: owner.userId, organizationId: org.id, role: "OWNER" },
  });
  const orgRowDated = async (plan: ClosingPlan) =>
    (
      await prisma.organizationEarnings.findUniqueOrThrow({
        where: { id: plan.orgRowId! },
        select: { holdUntilAt: true },
      })
    ).holdUntilAt !== null;

  const twoWeeks = await seedClosingPlan({ organizationId: org.id });
  await sweep(twoWeeks.occurrenceId)();
  expect(await renewedRows(twoWeeks)()).toEqual(
    requiredFor([twoWeeks.buyer.userId]),
  );
  expect(await orgRowDated(twoWeeks)).toBe(false);

  // Its only session delivered, nothing is owed after it: the last week matures and no cycle opens.
  const oneWeek = await seedClosingPlan({
    organizationId: org.id,
    totalSessions: 1,
  });
  await sweep(oneWeek.occurrenceId)();
  expect(await orgRowDated(oneWeek)).toBe(true);
  expect(await verdictAndWeek(oneWeek)()).toBe("COMPLETED dated");
  expect(await renewedRows(oneWeek)()).toEqual([]);
});

it("a verdict that leaves a session scheduled dates the week it matured and stages no bell and no email", async () => {
  const plan = await seedClosingPlan();
  await plan.session(2, new Date(Date.now() + 3 * DAY_MS));

  await sweep(plan.occurrenceId)();

  expect(await verdictAndWeek(plan)()).toBe("COMPLETED dated");
  expect(await renewedRows(plan)()).toEqual([]);
  expect(await renewedBells(plan)()).toBe(0);
});

it("two closures in one plan week send one renewal notice; a closure in a later week sends the next", async () => {
  const plan = await seedApprovedPlan(new Date(Date.now() - 10 * DAY_MS), {
    sessionsPerWeek: 2,
    totalSessions: 6,
  });
  const heldAndDecided = async (ordinal: number, startsAt: Date) => {
    const session = await plan.session(ordinal, startsAt);
    await settledRoomWithStay(
      session.id,
      [plan.host.userId, plan.buyer.userId],
      session.endsAt,
    );
    return sweep(session.id)();
  };
  const notices = async () => ({
    emails: (
      await emailRows(
        "SUBSCRIPTION_RENEWED",
        `subscription:${plan.mentorshipId}`,
      )
    ).length,
    bells: await bellRows("subscription-renewed", [plan.buyer.userId])(),
  });
  const firstWeek = new Date(Date.now() - 9 * DAY_MS);

  await heldAndDecided(1, firstWeek);
  // Placed and held after the first closed the week: the same plan week, so no second notice.
  await heldAndDecided(2, new Date(firstWeek.getTime() + 2 * HOUR_MS));
  expect(await notices()).toEqual({ emails: 1, bells: 1 });

  await heldAndDecided(3, new Date(Date.now() - 4 * HOUR_MS));
  expect(await notices()).toEqual({ emails: 2, bells: 2 });
});

/** The ops outcome door ruling the plan's first session `outcome`, as `operatorUserId`. */
const ruled =
  (
    plan: ClosingPlan,
    operatorUserId: string,
    outcome: "HELD" | "PLATFORM_OUTAGE",
  ) =>
  () =>
    prisma.$transaction((tx) =>
      setSessionOutcome(tx, {
        occurrenceId: plan.occurrenceId,
        outcome,
        actorUserId: operatorUserId,
      }),
    );
const ruledHeld = (plan: ClosingPlan, operatorUserId: string) =>
  ruled(plan, operatorUserId, "HELD");

const refusedUnprepared = (outcome: Promise<unknown>) =>
  expect(outcome).rejects.toMatchObject({ code: "NOTICE_UNPREPARED" });

it.each(EMAIL_FAULTS)(
  "a staff void that leaves a session owed and none scheduled commits with the cycle notice; a failed email %s keeps the session as it was",
  async (fault) => {
    // Its only session delivered: nothing is owed until staff void it.
    const plan = await seedClosingPlan({ totalSessions: 1 });
    const operator = await seedConsultee();
    await sweep(plan.occurrenceId)();

    await expectEmailCommitsWithChange(
      {
        emailType: "SUBSCRIPTION_RENEWED",
        run: ruled(plan, operator.userId, "PLATFORM_OUTAGE"),
        status: verdictAndWeek(plan),
        before: "COMPLETED dated",
        after: "VOIDED undated",
        rows: renewedRows(plan),
        expected: requiredFor([plan.buyer.userId]),
        bells: renewedBells(plan),
        failed: fault === "render" ? refusedUnprepared : undefined,
        again: async (outcome) => void (await outcome),
      },
      fault,
    );
    expect(await renewedBells(plan)()).toBe(1);
  },
);

it("a parked verdict's notice, a staff void and its undoing are one plan week: one notice", async () => {
  const plan = await seedClosingPlan({ room: false });
  const operator = await seedConsultee();
  await sweep(plan.occurrenceId)();
  expect(await renewedBells(plan)()).toBe(1);

  await ruled(plan, operator.userId, "PLATFORM_OUTAGE")();
  expect(await verdictAndWeek(plan)()).toBe("VOIDED undated");
  await ruledHeld(plan, operator.userId)();
  expect(await verdictAndWeek(plan)()).toBe("COMPLETED dated");

  expect(await renewedRows(plan)()).toEqual(requiredFor([plan.buyer.userId]));
  expect(await renewedBells(plan)()).toBe(1);
});

it("staff undoing an incident's void of a session no verdict had decided send its week's notice", async () => {
  const plan = await seedClosingPlan();
  const operator = await seedConsultee();
  const { startsAt } = await prisma.appointmentOccurrence.findUniqueOrThrow({
    where: { id: plan.occurrenceId },
    select: { startsAt: true },
  });
  await declareOver(startsAt, operator.userId);
  expect(await verdictAndWeek(plan)()).toBe("VOIDED undated");
  expect(await renewedBells(plan)()).toBe(0);

  await ruledHeld(plan, operator.userId)();

  expect(await renewedRows(plan)()).toEqual(requiredFor([plan.buyer.userId]));
  expect(await renewedBells(plan)()).toBe(1);
});

it("a verdict while a released session waits sends nothing; that session, placed again, sends the notice with its own verdict", async () => {
  const plan = await seedClosingPlan({ totalSessions: 3 });
  const released = await plan.session(2, new Date(Date.now() + 2 * DAY_MS));
  await prisma.appointmentOccurrence.update({
    where: { id: released.id },
    data: { completionStatus: "RESCHEDULED", isTentative: true },
  });
  await sweep(plan.occurrenceId)();
  expect(await renewedBells(plan)()).toBe(0);

  // Placed at its new time, held there, and decided.
  const startsAt = new Date(Date.now() - 2 * HOUR_MS);
  await prisma.appointmentOccurrence.update({
    where: { id: released.id },
    data: {
      completionStatus: "SCHEDULED",
      isTentative: false,
      startsAt,
      endsAt: new Date(startsAt.getTime() + HOUR_MS),
    },
  });
  await settledRoomWithStay(
    released.id,
    [plan.host.userId, plan.buyer.userId],
    new Date(startsAt.getTime() + HOUR_MS),
  );
  await sweep(released.id)();

  expect(await renewedRows(plan)()).toEqual(requiredFor([plan.buyer.userId]));
  expect(await renewedBells(plan)()).toBe(1);
});

it("a parked verdict on the plan's last scheduled session sends the cycle notice; ruling it held later dates the week and sends nothing more", async () => {
  const plan = await seedClosingPlan({ room: false });
  const operator = await seedConsultee();

  expect(await sweep(plan.occurrenceId)()).toMatchObject({
    to: "UNVERIFIED",
    moved: true,
  });
  expect(await verdictAndWeek(plan)()).toBe("UNVERIFIED undated");
  expect(await renewedRows(plan)()).toEqual(requiredFor([plan.buyer.userId]));

  await ruledHeld(plan, operator.userId)();

  expect(await verdictAndWeek(plan)()).toBe("COMPLETED dated");
  expect(await renewedRows(plan)()).toEqual(requiredFor([plan.buyer.userId]));
  expect(await renewedBells(plan)()).toBe(1);
});

it("a session parked before the week's claim existed, ruled delivered, sends exactly one bell and one email", async () => {
  const plan = await seedClosingPlan({ room: false });
  const operator = await seedConsultee();
  // Parked by an earlier sweep that claimed nothing and staged no notice.
  await prisma.appointmentOccurrence.update({
    where: { id: plan.occurrenceId },
    data: {
      completionStatus: "UNVERIFIED",
      outcome: "OFFLINE",
      outcomeAt: new Date(),
    },
  });

  await ruledHeld(plan, operator.userId)();

  expect(await verdictAndWeek(plan)()).toBe("COMPLETED dated");
  expect(await renewedRows(plan)()).toEqual(requiredFor([plan.buyer.userId]));
  expect(await renewedBells(plan)()).toBe(1);
});

it("a verdict after the plan's scheduling window ended dates the week and promises no next batch", async () => {
  const plan = await seedClosingPlan();
  await prisma.mentorship.update({
    where: { id: plan.mentorshipId },
    data: { planEndsAt: new Date(Date.now() - HOUR_MS) },
  });

  await sweep(plan.occurrenceId)();

  expect(await verdictAndWeek(plan)()).toBe("COMPLETED dated");
  expect(await renewedRows(plan)()).toEqual([]);
  expect(await renewedBells(plan)()).toBe(0);
});

type DoorRun = (
  plan: ClosingPlan,
  operatorUserId: string,
) => Promise<() => Promise<unknown>>;

it.each<[string, { room: boolean }, DoorRun]>([
  [
    "the outcome sweep's verdict",
    { room: true },
    async (plan) => sweep(plan.occurrenceId),
  ],
  [
    "the ops door's ruling of a parked session",
    { room: false },
    async (plan, operatorUserId) => {
      await sweep(plan.occurrenceId)();
      return ruledHeld(plan, operatorUserId);
    },
  ],
  [
    "a declared incident's void of a delivered session",
    { room: true },
    async (plan, operatorUserId) => {
      await sweep(plan.occurrenceId)();
      const { startsAt } = await prisma.appointmentOccurrence.findUniqueOrThrow(
        {
          where: { id: plan.occurrenceId },
          select: { startsAt: true },
        },
      );
      return () => declareOver(startsAt, operatorUserId);
    },
  ],
])(
  "%s takes the plan's tranche lock once, before any row lock or write",
  async (_door, { room }, arrange) => {
    const plan = await seedClosingPlan({ room });
    const operator = await seedConsultee();
    const run = await arrange(plan, operator.userId);

    // An incident voids every session in its window, so other plans' transactions may show too; each must hold the order.
    const order = await trancheLockOrder(run);
    expect(order.length).toBeGreaterThan(0);
    expect(order.filter((t) => t.taken !== 1 || !t.beforeRows)).toEqual([]);
  },
);

/** A plan whose first session the sweep held, a learner's cancel that owes no refund, and an incident over that session. */
async function heldPlanUnderIncident() {
  const plan = await seedClosingPlan();
  // Booked with the plan, before the session started, so the seat held it.
  const bookedAt = new Date(Date.now() - 10 * DAY_MS);
  await prisma.appointmentParticipant.updateMany({
    where: { appointmentId: plan.appointmentId },
    data: { createdAt: bookedAt },
  });
  await prisma.payment.updateMany({
    where: { appointmentId: plan.appointmentId },
    data: { createdAt: bookedAt },
  });
  await sweep(plan.occurrenceId)();
  await noRefundPolicy(plan.appointmentId);
  const operator = await seedConsultee();
  const { startsAt } = await prisma.appointmentOccurrence.findUniqueOrThrow({
    where: { id: plan.occurrenceId },
    select: { startsAt: true },
  });
  const incident = await incidentOver(startsAt, operator.userId);
  return { plan, incidentId: incident.id };
}

const remediesOf = async (incidentId: string) =>
  (
    await prisma.incidentRemedy.findMany({
      where: { incidentId },
      select: { kind: true, doneAt: true, attempts: true },
    })
  ).map((r) => ({
    kind: r.kind,
    done: r.doneAt !== null,
    attempts: r.attempts,
  }));

it("an incident voiding a plan session the learner cancelled after the scan read it owes the session in cash, never a plan extension", async () => {
  const { plan, incidentId } = await heldPlanUnderIncident();
  // The scan's read, taken while the plan was live.
  const scanned = await prisma.appointmentOccurrence.findUniqueOrThrow({
    where: { id: plan.occurrenceId },
    select: RETRO_SELECT,
  });
  expect((await learnerCancels(plan.buyer, plan.appointmentId)).status).toBe(
    200,
  );

  await voidForIncident(scanned, incidentId, new Date());

  expect(await remediesOf(incidentId)).toEqual([
    { kind: "REFUND_NOW", done: false, attempts: 0 },
  ]);
  const { refundOwedKey } = await prisma.payment.findUniqueOrThrow({
    where: { id: plan.paymentId },
    select: { refundOwedKey: true },
  });
  expect(refundOwedKey).not.toBeNull();
});

/** A consultation whose one session ended three hours ago in a room both sides held. */
async function seedHeldConsultation() {
  const host = await seedHost();
  const learner = await seedConsultee();
  const startsAt = new Date(Date.now() - 4 * HOUR_MS);
  const endsAt = new Date(startsAt.getTime() + HOUR_MS);
  const booking = await seedOneToOne(
    "consultation",
    host,
    learner,
    { startsAt, endsAt },
    { status: "APPROVED", isTentative: false },
  );
  await settledRoomWithStay(
    booking.occurrenceId,
    [host.userId, learner.userId],
    endsAt,
  );
  return booking.occurrenceId;
}

it("the verdict's transaction sends a pinned number of statements: closing a cycle, leaving one open, and a consultation's", async () => {
  const closing = await seedClosingPlan();
  const open = await seedClosingPlan();
  await open.session(2, new Date(Date.now() + 3 * DAY_MS));
  const consultation = await seedHeldConsultation();

  const counts = {
    closing: await largestTransactionOf(sweep(closing.occurrenceId)),
    open: await largestTransactionOf(sweep(open.occurrenceId)),
    consultation: await largestTransactionOf(sweep(consultation)),
  };
  process.stderr.write(`verdict statements: ${JSON.stringify(counts)}\n`);
  expect(counts).toEqual({ closing: 23, open: 13, consultation: 8 });
});

it.each([1, 2, 3])(
  "round %i: a learner's cancel racing the closing verdict waits for it on the appointment lock: no deadlock, the verdict lands first and the cancel after it",
  async () => {
    const plan = await seedClosingPlan();
    await noRefundPolicy(plan.appointmentId);
    const verdictParked = gate();
    const cancelParked = gate();
    occurrenceWritePauses.after = {
      to: "COMPLETED",
      pause: verdictParked.park,
    };
    occurrenceWritePauses.before = {
      to: "CANCELLED",
      pause: cancelParked.park,
    };
    let cancelWroteSessions = false;
    void cancelParked.arrived.then(() => {
      cancelWroteSessions = true;
    });
    const refusals = watchLockRefusals(plan.appointmentId);

    // The verdict holds its session row mid-write; the cancel must be refused the appointment lock
    // and so never reach its session write while the verdict is open.
    const verdict = sweep(plan.occurrenceId)();
    let cancelled: ReturnType<typeof learnerCancels> | null = null;
    let refusedWhileOpen = false;
    let wroteSessionsWhileOpen = true;
    try {
      await verdictParked.arrived;
      // The no-refund policy shows ₹0 before the verdict and after it.
      cancelled = learnerCancels(plan.buyer, plan.appointmentId, {
        expectedRefundPaise: 0,
      });
      refusedWhileOpen = await refusals.until(5_000).then(
        () => true,
        () => false,
      );
      wroteSessionsWhileOpen = cancelWroteSessions;
    } finally {
      verdictParked.open();
      cancelParked.open();
      refusals.restore();
    }
    // Both sides finish before anything is judged, so a failing round leaves no transaction behind.
    const [decision, response] = await Promise.allSettled([verdict, cancelled]);
    const { status: mentorship } = await prisma.mentorship.findUniqueOrThrow({
      where: { id: plan.mentorshipId },
      select: { status: true },
    });
    expect({
      refusedWhileOpen,
      wroteSessionsWhileOpen,
      decision,
      cancel: response,
      mentorship,
      after: await verdictAndWeek(plan)(),
      emails: await renewedRows(plan)(),
    }).toMatchObject({
      refusedWhileOpen: true,
      wroteSessionsWhileOpen: false,
      decision: { value: { kind: "written", moved: true } },
      cancel: { value: { status: 200 } },
      mentorship: "CANCELLED",
      after: "COMPLETED dated",
      emails: requiredFor([plan.buyer.userId]),
    });
  },
);
