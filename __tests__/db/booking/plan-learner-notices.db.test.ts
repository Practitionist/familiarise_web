/**
 * What a mentorship's learner is told about the plan itself, once each, on real
 * Postgres: a plan whose end waits for a session's result is in review, a week
 * that ended with sessions never placed is named, and a second missed session
 * in a row says what is left and how to stop.
 */
import { formatInTimeZone } from "date-fns-tz";
import { expect, it, vi } from "vitest";
import "./harness-cancel-route";
vi.mock("../../../lib/novu/stage-then-attempt", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).noFlushMock(),
);
vi.mock("../../../lib/email/render", () => ({
  __esModule: true,
  renderEmail: async () => ({ html: "<p>rendered</p>", text: "rendered" }),
}));

import prisma from "../../../lib/prisma";
import {
  decideSlotOutcome,
  OUTCOME_SLOT_SELECT,
} from "../../../lib/booking/session-outcome-sweep";
import {
  tellPlanLearner,
  weekClosedNotice,
} from "../../../lib/booking/plan-learner-notice";
import {
  hasWeekNoticeToSend,
  weekNudgeDedupeKey,
} from "../../../lib/booking/week-nudge";
import {
  MENTORSHIP_WEEK_NUDGE_EMAIL_TYPE,
  unplacedWeekNudgeEntityRef,
} from "../../../lib/email/senders/booking";
import { deriveTransactionId } from "../../../lib/novu/outbox";
import { NOVU_WORKFLOWS } from "../../../lib/novu/workflows";
import { settleCancelledSessions } from "../../../scripts/appointments/settle-cancelled-sessions";
import { HOUR_MS } from "./harness";
import { seedLivePlan, type LivePlan } from "./harness-plan-sessions";
import { openHostVoid, settledRoomWithStay } from "./harness-verdicts";

const DAY_MS = 24 * HOUR_MS;
const hourMark = (ms: number) => new Date(Math.floor(ms / HOUR_MS) * HOUR_MS);

const bellsTo = async (plan: LivePlan) =>
  (
    await prisma.notificationOutbox.findMany({
      where: {
        entityRef: `appointment:${plan.appointmentId}`,
        workflowId: "general-announcement",
      },
      select: { recipients: true, payload: true },
    })
  ).map((b) => ({
    to: b.recipients,
    title: (b.payload as { title: string }).title,
  }));

it("a plan at its end with an unconfirmed miss waits, and its learner alone is told once that it is in review", async () => {
  const plan = await seedLivePlan([hourMark(Date.now() - 5 * HOUR_MS)]);
  await openHostVoid(plan.occurrenceIds[0], plan.learner.userId);
  await prisma.mentorship.update({
    where: { id: plan.mentorshipId },
    data: { planEndsAt: new Date(Date.now() - HOUR_MS) },
  });

  await settleCancelledSessions();
  await settleCancelledSessions();

  expect(await bellsTo(plan)).toEqual([
    { to: [plan.learner.userId], title: "Your plan is in review" },
  ]);
  expect(
    await prisma.mentorship.findUniqueOrThrow({
      where: { id: plan.mentorshipId },
      select: { status: true },
    }),
  ).toMatchObject({ status: "APPROVED" });
});

it("one key is told once, however often the job asks", async () => {
  const plan = await seedLivePlan([hourMark(Date.now() + 5 * DAY_MS)]);
  const tell = () =>
    tellPlanLearner({
      key: `mentorship-week-closed:${plan.mentorshipId}:3`,
      learnerUserId: plan.learner.userId,
      appointmentId: plan.appointmentId,
      organizationId: null,
      notice: weekClosedNotice({
        planTitle: "Database tier plan",
        weekNumber: 3,
        notPlaced: 1,
      }),
    });

  expect([await tell(), await tell()]).toEqual([true, false]);
  expect(await bellsTo(plan)).toEqual([
    {
      to: [plan.learner.userId],
      title: "Week 3 ended with sessions not placed",
    },
  ]);
});

it("a session in between that no one has judged yet ends the row of missed ones, and is not one of them", async () => {
  const plan = await seedLivePlan([
    hourMark(Date.now() - 14 * DAY_MS),
    hourMark(Date.now() - 7 * DAY_MS),
    hourMark(Date.now() - 2 * HOUR_MS),
    hourMark(Date.now() + 7 * DAY_MS),
  ]);
  const [missed, , third] = plan.occurrenceIds;
  await prisma.appointmentOccurrence.update({
    where: { id: missed },
    data: {
      completionStatus: "COMPLETED",
      outcome: "LEARNER_ABSENT",
      outcomeAt: new Date(),
      outcomeConfirmedAt: new Date(),
    },
  });
  await settledRoomWithStay(third, plan.host.userId, new Date());
  await decideSlotOutcome(
    await prisma.appointmentOccurrence.findUniqueOrThrow({
      where: { id: third },
      select: OUTCOME_SLOT_SELECT,
    }),
    { now: new Date(), outages: [] },
  );

  const proposed = await prisma.notificationOutbox.findMany({
    where: {
      entityRef: `appointment:${plan.appointmentId}`,
      workflowId: "session-outcome-proposed",
      recipients: { has: plan.learner.userId },
    },
    select: { payload: true },
  });
  expect(proposed).toHaveLength(1);
  expect(JSON.stringify(proposed)).not.toContain("in a row");
});

it("a week that closed short is work for the job until its learner is told, and an open one until its expert is reminded", async () => {
  // A plan that began eight days ago at noon, one of its week's sessions never placed.
  const now = new Date();
  now.setUTCHours(12, 0, 0, 0);
  const plan = await seedLivePlan([hourMark(now.getTime() - 7 * DAY_MS)]);
  await prisma.mentorship.update({
    where: { id: plan.mentorshipId },
    data: {
      sessionsTotal: 4,
      sessionsPerWeek: 2,
      schedulingPeriodStartsAt: new Date(now.getTime() - 8 * DAY_MS),
      schedulingTimezone: "UTC",
      planEndsAt: new Date(now.getTime() + 20 * DAY_MS),
    },
  });
  const others = await prisma.mentorship.findMany({
    where: { status: "APPROVED", id: { not: plan.mentorshipId } },
    select: { id: true },
  });
  const asks = () =>
    prisma.$transaction(async (tx) => {
      // Only this plan is read: another suite's may be short as well.
      await tx.mentorship.updateMany({
        where: { id: { in: others.map((o) => o.id) } },
        data: { deletedAt: now },
      });
      const work = await hasWeekNoticeToSend(tx, now);
      await tx.mentorship.updateMany({
        where: { id: { in: others.map((o) => o.id) } },
        data: { deletedAt: null },
      });
      return work;
    });
  expect(await asks()).toBe(true);

  // The expert of the open second week hears once by bell and once by email.
  const { expertProfile: expert } =
    await prisma.mentorshipPlan.findFirstOrThrow({
      where: { mentorships: { some: { id: plan.mentorshipId } } },
      select: {
        expertProfile: {
          select: { id: true, user: { select: { timezone: true } } },
        },
      },
    });
  const localDay = formatInTimeZone(
    now,
    expert.user.timezone ?? "UTC",
    "yyyy-MM-dd",
  );
  const remindedByBell = () =>
    prisma.notificationOutbox.create({
      data: {
        workflowId: NOVU_WORKFLOWS.NEW_BOOKING_REQUEST,
        kind: "SINGLE",
        recipients: [plan.host.userId],
        payload: {},
        transactionId: deriveTransactionId(
          NOVU_WORKFLOWS.NEW_BOOKING_REQUEST,
          [plan.host.userId],
          {},
          weekNudgeDedupeKey(expert.id, localDay),
        ),
      },
    });
  const remindedByEmail = () =>
    prisma.emailOutbox.create({
      data: {
        recipient: "expert@example.test",
        subject: "Week",
        htmlBody: "<p>Week</p>",
        emailType: MENTORSHIP_WEEK_NUDGE_EMAIL_TYPE,
        entityRef: unplacedWeekNudgeEntityRef(expert.id, localDay),
      },
    });

  await tellPlanLearner({
    key: `mentorship-week-closed:${plan.mentorshipId}:1`,
    learnerUserId: plan.learner.userId,
    appointmentId: plan.appointmentId,
    organizationId: null,
    notice: weekClosedNotice({
      planTitle: "Database tier plan",
      weekNumber: 1,
      notPlaced: 1,
    }),
  });
  expect(await asks()).toBe(true);
  await remindedByBell();
  expect(await asks()).toBe(true);
  await remindedByEmail();
  expect(await asks()).toBe(false);
});

it("a learner's second missed session in a row says how many are left and how to stop", async () => {
  const plan = await seedLivePlan([
    hourMark(Date.now() - 14 * DAY_MS),
    hourMark(Date.now() - 7 * DAY_MS),
    hourMark(Date.now() - 2 * HOUR_MS),
    hourMark(Date.now() + 7 * DAY_MS),
  ]);
  const [held, missed, third] = plan.occurrenceIds;
  await prisma.appointmentOccurrence.update({
    where: { id: held },
    data: { completionStatus: "COMPLETED", outcome: "HELD" },
  });
  await prisma.appointmentOccurrence.update({
    where: { id: missed },
    data: {
      completionStatus: "COMPLETED",
      outcome: "LEARNER_ABSENT",
      outcomeAt: new Date(),
      outcomeConfirmedAt: new Date(),
    },
  });
  await settledRoomWithStay(third, plan.host.userId, new Date());

  await decideSlotOutcome(
    await prisma.appointmentOccurrence.findUniqueOrThrow({
      where: { id: third },
      select: OUTCOME_SLOT_SELECT,
    }),
    { now: new Date(), outages: [] },
  );

  const proposed = await prisma.notificationOutbox.findMany({
    where: {
      entityRef: `appointment:${plan.appointmentId}`,
      recipients: { has: plan.learner.userId },
    },
    select: { payload: true },
  });
  expect(JSON.stringify(proposed)).toContain(
    "That is 2 sessions in a row you missed. 1 session is left on your plan.",
  );
});
