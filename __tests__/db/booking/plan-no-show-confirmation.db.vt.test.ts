/**
 * An expert's no-show on a plan session through every door that confirms it, on
 * real Postgres: a ₹6,000 plan of 4 sessions whose expert missed session 4 gets
 * one strike, a plan end 7 days later and one notice to each side, whichever
 * door confirms first (the window-close pass also on the learner's agreeing
 * report, before the window closes), and every door run again changes nothing.
 * A miss confirmed after the plan's end reopens it until 7 days after the
 * confirmation, and the plan-end settlement waits for it; a cancelled plan, or
 * one whose money went back, is not reopened, and its notices say so. Both
 * notices are required, so a recipient's switches cannot stop them, and the
 * window-close pass reports their render failures once per run. An
 * operator's later overturn keeps the strike and the days, as the consultation
 * path keeps its strike. A late ruling on a closed plan is
 * `plan-no-show-late-refund.db.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("../../../lib/novu", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module.vt")>(
      "../../fixtures/noop-module.vt",
    )
  ).noopModule(),
);
vi.mock("../../../lib/novu/stage-then-attempt", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).noFlushMock(),
);
// React Email's renderer needs ESM dynamic import, which jest lacks; the staged row is what is pinned.
const mockRender = vi.hoisted(() => ({ fails: false }));
vi.mock("../../../lib/email/render", () => ({
  __esModule: true,
  renderEmail: async () => {
    if (mockRender.fails) throw new Error("Database tier template failure");
    return { html: "<p>rendered</p>", text: "rendered" };
  },
}));
// What reaches Sentry: one event per call to either.
vi.mock("../../../lib/observability/report", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/observability/report")>(
    "../../../lib/observability/report",
  )),
  reportSentryError: vi.fn(),
}));
vi.mock("@sentry/nextjs", async () => ({
  ...(await vi.importActual<typeof import("@sentry/nextjs")>("@sentry/nextjs")),
  captureException: vi.fn(),
}));
// The reviewed notice is not this suite's subject, and its renderer needs --experimental-vm-modules under Jest.
vi.mock("../../../lib/booking/outcome-notices", async () => ({
  ...(await vi.importActual<
    typeof import("../../../lib/booking/outcome-notices")
  >("../../../lib/booking/outcome-notices")),
  prepareReviewedOutcomeNotices: async () => null,
}));

import { randomUUID } from "node:crypto";
import * as Sentry from "@sentry/nextjs";
import prisma from "../../../lib/prisma";
import { reportSentryError } from "../../../lib/observability/report";
import {
  planEndRefundKey,
  settleCancelledSessions,
} from "../../../scripts/appointments/settle-cancelled-sessions";
import { refundDoor } from "./harness-edges.vt";
import { confirmClosedOutcomes } from "../../../lib/booking/session-outcome-sweep";
import {
  confirmSessionOutcome,
  overturnSessionOutcome,
} from "../../../lib/backoffice/session-outcomes";
import { HOUR_MS, seedConsultee } from "./harness";
import {
  confirmedAt,
  fileReport,
  openHostVoid,
  settledRoomWithStay,
} from "./harness-verdicts";
import {
  planAfter,
  seedLivePlan,
  toldBothOnce,
  type LivePlan,
} from "./harness-plan-sessions";

const hoursAgo = (hours: number) =>
  new Date(Math.floor((Date.now() - hours * HOUR_MS) / HOUR_MS) * HOUR_MS);

/** Sessions 1 to 3 held; the expert missed session 4, recorded 49 hours ago with its report window closed. */
async function seedMissedFourth(organizationId: string | null = null) {
  const plan = await seedLivePlan(
    [24 * 21, 24 * 14, 24 * 7, 52].map(hoursAgo),
    600_000,
    organizationId,
  );
  const missed = plan.occurrenceIds[3];
  await prisma.appointmentOccurrence.updateMany({
    where: { id: { in: plan.occurrenceIds.slice(0, 3) } },
    data: { completionStatus: "COMPLETED", outcome: "HELD" },
  });
  await prisma.appointmentOccurrence.update({
    where: { id: missed },
    data: {
      completionStatus: "VOIDED",
      outcome: "HOST_ABSENT",
      outcomeAt: hoursAgo(49),
      voidedAt: hoursAgo(49),
    },
  });
  // The learner waited the whole hour; the expert never came.
  await settledRoomWithStay(missed, plan.learner.userId, hoursAgo(50));
  return { plan, missed };
}

type Door = (plan: LivePlan, occurrenceId: string) => Promise<unknown>;

const DOORS: Record<string, Door> = {
  "the window-close pass": () => confirmClosedOutcomes(new Date(), () => false),
  "ops Confirm": async (_plan, occurrenceId) => {
    const confirmed = await prisma
      .$transaction((tx) =>
        confirmSessionOutcome(tx, { occurrenceId, outcome: "HOST_ABSENT" }),
      )
      // A confirmed verdict answers SESSION_MOVED: the repeat changes nothing.
      .catch(() => null);
    await confirmed?.afterCommit?.();
  },
  "ops set-outcome": async (_plan, occurrenceId) =>
    overturnSessionOutcome({
      occurrenceId,
      outcome: "HOST_ABSENT",
      actorUserId: (await seedConsultee()).userId,
    }),
};

it.each(Object.keys(DOORS))(
  "confirmed by %s: one strike, the plan's end 7 days later, both sides told once; every door again changes nothing",
  async (door) => {
    const { plan, missed } = await seedMissedFourth();
    const once = {
      extendedDays: 7,
      dropped: 0,
      strikes: ["CONSULTANT_NO_SHOW"],
      ...toldBothOnce(plan, "PLAN_SESSION_MISSED"),
    };

    await DOORS[door](plan, missed);

    expect(await confirmedAt(missed)).not.toBeNull();
    expect(await planAfter(plan)).toEqual(once);
    for (const again of Object.values(DOORS)) await again(plan, missed);
    expect(await planAfter(plan)).toEqual(once);
  },
);

it("reaches both sides with their bells and appointment emails switched off: both notices are required", async () => {
  const { plan, missed } = await seedMissedFourth();
  const muted = {
    allNotifications: false,
    inAppEnabled: false,
    emailEnabled: false,
    appointmentReminders: false,
  };
  for (const userId of [plan.learner.userId, plan.host.userId]) {
    await prisma.notificationPreference.upsert({
      where: { userId },
      create: { userId, ...muted },
      update: muted,
    });
  }

  await DOORS["the window-close pass"](plan, missed);

  expect(await planAfter(plan)).toEqual({
    extendedDays: 7,
    dropped: 0,
    strikes: ["CONSULTANT_NO_SHOW"],
    ...toldBothOnce(plan, "PLAN_SESSION_MISSED"),
  });
  const bells = await prisma.notificationOutbox.findMany({
    where: {
      entityRef: `appointment:${plan.appointmentId}`,
      workflowId: "general-announcement",
    },
    select: { payload: true },
  });
  expect(bells.map((b) => b.payload)).toEqual([
    expect.objectContaining({ requiredNotice: "NO_SHOW_CONFIRMED" }),
    expect.objectContaining({ requiredNotice: "NO_SHOW_CONFIRMED" }),
  ]);
});

it("a window-close pass whose notice emails fail to render reports them once for the run, not once per recipient", async () => {
  const first = await seedMissedFourth();
  const second = await seedMissedFourth();
  vi.mocked(reportSentryError, { deep: true }).mockClear();
  vi.mocked(Sentry.captureException, { deep: true }).mockClear();
  mockRender.fails = true;
  try {
    await DOORS["the window-close pass"](first.plan, first.missed);
  } finally {
    mockRender.fails = false;
  }

  // Both confirmations stand: a render failure never rolls back the strike or the extension.
  for (const { plan } of [first, second]) {
    expect(await planAfter(plan)).toMatchObject({
      extendedDays: 7,
      strikes: ["CONSULTANT_NO_SHOW"],
    });
  }
  const perRecipient = vi
    .mocked(Sentry.captureException, { deep: true })
    .mock.calls.filter(
      ([, hint]) =>
        (hint as { tags?: { emailType?: string } } | undefined)?.tags
          ?.emailType === "PLAN_SESSION_MISSED",
    );
  expect(perRecipient).toEqual([]);
  const renderReports = vi
    .mocked(reportSentryError, { deep: true })
    .mock.calls.filter(([, opts]) => opts?.op === "plan-no-show.notice-render");
  expect(renderReports).toHaveLength(1);
  const [[, opts]] = renderReports;
  const sample = (opts?.extra?.sample ?? []) as { appointmentId?: string }[];
  expect(sample.map((s) => s.appointmentId)).toEqual(
    expect.arrayContaining([
      first.plan.appointmentId,
      second.plan.appointmentId,
    ]),
  );
});

it("the learner's agreeing report confirms the miss before the window closes: one strike, 7 days, both told once", async () => {
  const plan = await seedLivePlan([24 * 21, 24 * 14, 24 * 7, 6].map(hoursAgo));
  const missed = plan.occurrenceIds[3];
  await prisma.appointmentOccurrence.updateMany({
    where: { id: { in: plan.occurrenceIds.slice(0, 3) } },
    data: { completionStatus: "COMPLETED", outcome: "HELD" },
  });
  // Recorded three hours ago, its window open: the learner waited the hour, then reported the expert absent.
  await openHostVoid(missed, plan.learner.userId);
  await fileReport(
    plan.learner.userId,
    { appointmentId: plan.appointmentId, occurrenceId: missed },
    "provider_no_show",
    new Date(Date.now() - HOUR_MS),
  );
  const once = {
    extendedDays: 7,
    dropped: 0,
    strikes: ["CONSULTANT_NO_SHOW"],
    ...toldBothOnce(plan, "PLAN_SESSION_MISSED"),
  };

  await DOORS["the window-close pass"](plan, missed);

  expect(await confirmedAt(missed)).not.toBeNull();
  expect(await planAfter(plan)).toEqual(once);
  for (const again of Object.values(DOORS)) await again(plan, missed);
  expect(await planAfter(plan)).toEqual(once);
});

it("an operator's later overturn to held leaves the strike and the 7 days, as the consultation path leaves its strike", async () => {
  const { plan, missed } = await seedMissedFourth();
  await DOORS["ops Confirm"](plan, missed);

  await overturnSessionOutcome({
    occurrenceId: missed,
    outcome: "HELD",
    actorUserId: (await seedConsultee()).userId,
  });

  expect(
    await prisma.appointmentOccurrence.findUniqueOrThrow({
      where: { id: missed },
      select: { completionStatus: true, outcome: true },
    }),
  ).toEqual({ completionStatus: "COMPLETED", outcome: "HELD" });
  expect(await planAfter(plan)).toMatchObject({
    extendedDays: 7,
    strikes: ["CONSULTANT_NO_SHOW"],
  });
});

const DAY_MS = 24 * HOUR_MS;

/** Ops Confirm at the given time, its notices attempted after the commit. */
async function confirmAt(occurrenceId: string, now: Date) {
  const confirmed = await prisma.$transaction((tx) =>
    confirmSessionOutcome(tx, { occurrenceId, outcome: "HOST_ABSENT", now }),
  );
  await confirmed.afterCommit?.();
}

const planOf = (plan: LivePlan) =>
  prisma.mentorship.findUniqueOrThrow({
    where: { id: plan.mentorshipId },
    select: { status: true, planEndsAt: true },
  });

const endPlanAt = (plan: LivePlan, planEndsAt: Date) =>
  prisma.mentorship.update({
    where: { id: plan.mentorshipId },
    data: { planEndsAt },
  });

it("confirmed a day after the plan's end, the plan reopens until 7 days after the confirmation", async () => {
  const { plan, missed } = await seedMissedFourth();
  await endPlanAt(plan, new Date(Date.now() - DAY_MS));
  const at = new Date();

  await confirmAt(missed, at);

  expect((await planOf(plan)).planEndsAt).toEqual(
    new Date(at.getTime() + 7 * DAY_MS),
  );
  expect(await planAfter(plan)).toMatchObject({
    strikes: ["CONSULTANT_NO_SHOW"],
    ...toldBothOnce(plan, "PLAN_SESSION_MISSED"),
  });
});

/** Each side's bell, title and body, as staged for the plan's appointment. */
async function bellsFor(plan: LivePlan) {
  const bells = await prisma.notificationOutbox.findMany({
    where: {
      entityRef: `appointment:${plan.appointmentId}`,
      workflowId: "general-announcement",
    },
    select: { recipients: true, payload: true },
  });
  return new Map(
    bells.map((b) => {
      const payload = b.payload as { title: string; content: string };
      return [b.recipients[0], `${payload.title} ${payload.content}`];
    }),
  );
}

const cancelPlan = (plan: LivePlan) =>
  prisma.mentorship.update({
    where: { id: plan.mentorshipId },
    data: { status: "CANCELLED", cancelledAt: new Date() },
  });

const loseDispute = (plan: LivePlan) =>
  prisma.dispute.create({
    data: {
      paymentId: plan.paymentId,
      amountPaise: BigInt(600_000),
      deductedAmountPaise: BigInt(600_000),
      reason: "fraudulent",
      status: "LOST",
      disputeId: `disp_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
    },
  });

describe.each([
  [
    "a plan a ban cancelled after the miss",
    cancelPlan,
    /refunded when your plan was cancelled|was cancelled, and the learner was refunded/,
  ],
  [
    "a plan whose payment dispute was lost",
    loseDispute,
    /already been returned|less anything already returned/,
  ],
] as const)("%s", (_label, settle, why) => {
  it.each(Object.keys(DOORS))(
    "confirmed by %s, is not reopened: one strike, both told the plan stays closed and why, never that the session is back",
    async (door) => {
      const { plan, missed } = await seedMissedFourth();
      await settle(plan);

      await DOORS[door](plan, missed);

      expect(await planAfter(plan)).toEqual({
        extendedDays: 0,
        dropped: 0,
        strikes: ["CONSULTANT_NO_SHOW"],
        ...toldBothOnce(plan, "PLAN_SESSION_MISSED"),
      });
      const bells = await bellsFor(plan);
      for (const userId of [plan.learner.userId, plan.host.userId]) {
        expect(bells.get(userId)).toMatch(why);
        expect(bells.get(userId)).not.toMatch(/back on your plan|went back to/);
      }
    },
  );
});

it("an organisation's plan: both bells carry the organisation's scope", async () => {
  const org = await prisma.organization.create({
    data: { name: "Database tier org", slug: `db-tier-${randomUUID()}` },
  });
  const { plan, missed } = await seedMissedFourth(org.id);

  await confirmAt(missed, new Date());

  const bells = await prisma.notificationOutbox.findMany({
    where: {
      entityRef: `appointment:${plan.appointmentId}`,
      workflowId: "general-announcement",
    },
    select: { payload: true },
  });
  expect(bells.map((b) => b.payload)).toEqual([
    expect.objectContaining({ organizationId: org.id, scope: "org" }),
    expect.objectContaining({ organizationId: org.id, scope: "org" }),
  ]);
});

describe("the plan-end settlement around a late confirmation", () => {
  beforeEach(() => {
    refundDoor.refundBookingPayment.mockReset();
    refundDoor.refundBookingPayment.mockImplementation(async function (args: {
      amountPaise?: number;
    }) {
      return {
        refundId: `rf_${randomUUID()}`,
        amountRefundedPaise: args.amountPaise ?? 0,
        status: "SUCCEEDED",
      };
    });
  });

  const planEndRefunds = (plan: LivePlan) =>
    refundDoor.refundBookingPayment.mock.calls
      .map(([args]) => args as { dedupeKey?: string; amountPaise?: number })
      .filter(
        (args) =>
          args.dedupeKey ===
          planEndRefundKey(plan.mentorshipId, plan.paymentId),
      )
      .map((args) => args.amountPaise);

  it("waits for the open verdict, then for the reopened end, then refunds the session never retaken", async () => {
    const { plan, missed } = await seedMissedFourth();
    await endPlanAt(plan, new Date(Date.now() - DAY_MS));

    // The verdict is open: the plan does not settle, so nothing is refunded before the confirmation.
    await settleCancelledSessions();
    expect((await planOf(plan)).status).toBe("APPROVED");
    expect(planEndRefunds(plan)).toEqual([]);

    const at = new Date();
    await confirmAt(missed, at);
    await settleCancelledSessions();
    expect(await planOf(plan)).toEqual({
      status: "APPROVED",
      planEndsAt: new Date(at.getTime() + 7 * DAY_MS),
    });
    expect(planEndRefunds(plan)).toEqual([]);

    // The reopened end passes with the session never retaken: 1 of 4 sessions of ₹6,000.
    await endPlanAt(plan, new Date(Date.now() - 60_000));
    await settleCancelledSessions();
    expect((await planOf(plan)).status).toBe("COMPLETED");
    expect(planEndRefunds(plan)).toEqual([150_000]);
  });
});
