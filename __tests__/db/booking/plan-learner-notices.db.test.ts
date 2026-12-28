/**
 * What a mentorship's learner is told about the plan itself, once each, on real
 * Postgres: a plan whose end waits for a session's result is in review, a week
 * that ended with sessions never placed is named, and a second missed session
 * in a row says what is left and how to stop.
 */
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
