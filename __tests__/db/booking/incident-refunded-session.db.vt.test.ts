/**
 * A plan session an incident refunds in cash, on real Postgres: once the plan reopens it can no longer be booked,
 * and no verdict gives it back while its refund is owed or sent. A ₹6,000 plan of four ₹1,500 sessions, past its end.
 */
import { expect, it, vi } from "vitest";
import "./harness-cancel-route.vt";
import "./harness-incident-walk.vt";
vi.mock("../../../lib/email/render", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).markupEmailMock(),
);
// The reviewed notice is not this suite's subject, and its renderer needs --experimental-vm-modules under Jest.
vi.mock("../../../lib/booking/outcome-notices", async () => ({
  ...(await vi.importActual<
    typeof import("../../../lib/booking/outcome-notices")
  >("../../../lib/booking/outcome-notices")),
  prepareReviewedOutcomeNotices: async () => null,
}));
import prisma from "../../../lib/prisma";
import { overturnSessionOutcome } from "../../../lib/backoffice/session-outcomes";
import { planRefundBasis } from "../../../lib/booking/plan-refund";
import { settleCancelledSessions } from "../../../scripts/appointments/settle-cancelled-sessions";
import { settlePlatformIncidentForOne } from "../../../scripts/appointments/settle-platform-incidents";
import { HOUR_MS, seedConsultee } from "./harness";
import { learnerCancels } from "./harness-class-series.vt";
import { refundDoor } from "./harness-edges.vt";
import { declareOver } from "./harness-incident";
import { handRefundSettlingOwed } from "./harness-release-doors.vt";
import {
  seedHalfHeldPlan,
  SHARE,
  type SeededPlan,
} from "./harness-outage-plan";
import {
  refundedPaise,
  refundOnRows,
  refundOnRowsEachTest,
} from "./harness-refunds.vt";

refundOnRowsEachTest();

const DAY_MS = 24 * HOUR_MS;

const rules = async (occurrenceId: string, outcome: "HOST_ABSENT" | "HELD") => {
  const operator = await seedConsultee();
  await overturnSessionOutcome({
    occurrenceId,
    outcome,
    actorUserId: operator.userId,
  });
};

/** Sessions the learner may still book. */
const bookable = async (plan: SeededPlan) =>
  (await planRefundBasis(prisma, plan.paymentId))?.removable;

/** The incident refunded session 1 after the plan's end; an expert absence on session 2 then reopened the plan. */
async function refundedThenReopened() {
  const plan = await seedHalfHeldPlan(new Date(Date.now() - HOUR_MS));
  const incidentId = await declareOver(plan.hit, plan.host.userId);
  await settlePlatformIncidentForOne(incidentId);
  await settlePlatformIncidentForOne(incidentId);
  expect(await refundedPaise(plan.paymentId)).toBe(SHARE);
  await rules(plan.occurrenceIds[1], "HOST_ABSENT");
  const { planEndsAt } = await prisma.mentorship.findUniqueOrThrow({
    where: { id: plan.mentorshipId },
    select: { planEndsAt: true },
  });
  expect(planEndsAt!.getTime()).toBeGreaterThan(Date.now());
  return plan;
}

it("the reopened plan offers the three sessions not refunded, never the fourth", async () => {
  const plan = await refundedThenReopened();

  expect(await bookable(plan)).toBe(3);
});

it("cancelling the reopened plan pays the other three, ₹6,000 in all", async () => {
  const plan = await refundedThenReopened();

  expect((await learnerCancels(plan.learner, plan.appointmentId)).status).toBe(
    200,
  );

  expect(await refundedPaise(plan.paymentId)).toBe(4 * SHARE);
});

it.each([
  [1, 3 * SHARE],
  [3, SHARE],
])(
  "the reopened plan ending with %i more held returns every session not held, once",
  async (held, refunded) => {
    const plan = await refundedThenReopened();
    for (let i = 0; i < held; i += 1) {
      const startsAt = new Date(plan.hit.getTime() + (14 + 7 * i) * DAY_MS);
      await prisma.appointmentOccurrence.create({
        data: {
          appointmentId: plan.appointmentId,
          ordinal: 3 + i,
          startsAt,
          endsAt: new Date(startsAt.getTime() + HOUR_MS),
          isTentative: false,
          expertProfileId: plan.host.expertProfileId,
          completionStatus: "COMPLETED",
        },
      });
    }
    await prisma.mentorship.update({
      where: { id: plan.mentorshipId },
      data: { planEndsAt: new Date(Date.now() - HOUR_MS) },
    });

    await settleCancelledSessions();

    expect(await refundedPaise(plan.paymentId)).toBe(refunded);
  },
);

it("a session whose incident refund is owed and not sent cannot be ruled held, and the refund then goes out once", async () => {
  const plan = await seedHalfHeldPlan(new Date(Date.now() - HOUR_MS));
  const incidentId = await declareOver(plan.hit, plan.host.userId);
  expect(refundDoor.refundBookingPayment).not.toHaveBeenCalled();

  await expect(rules(plan.occurrenceId, "HELD")).rejects.toMatchObject({
    code: "OUTCOME_SETTLED",
  });
  await settlePlatformIncidentForOne(incidentId);
  await expect(rules(plan.occurrenceId, "HELD")).rejects.toMatchObject({
    code: "OUTCOME_SETTLED",
  });

  expect(await refundedPaise(plan.paymentId)).toBe(SHARE);
  expect(
    await prisma.appointmentOccurrence.findUniqueOrThrow({
      where: { id: plan.occurrenceId },
      select: { completionStatus: true, outcome: true },
    }),
  ).toEqual({ completionStatus: "VOIDED", outcome: "PLATFORM_OUTAGE" });
});

it("a session whose owed refund an operator settled by hand cannot be ruled held", async () => {
  const plan = await seedHalfHeldPlan(new Date(Date.now() - HOUR_MS));
  await declareOver(plan.hit, plan.host.userId);
  await handRefundSettlingOwed(plan.paymentId, SHARE);

  await expect(rules(plan.occurrenceId, "HELD")).rejects.toMatchObject({
    code: "OUTCOME_SETTLED",
  });
});

it("a void whose place support already took off the plan and refunded is not paid again: ₹4,500 for three sessions not held", async () => {
  const plan = await seedHalfHeldPlan(new Date(Date.now() - HOUR_MS));
  await prisma.appointmentOccurrence.update({
    where: { id: plan.occurrenceId },
    data: {
      completionStatus: "VOIDED",
      outcome: "CUT_SHORT",
      outcomeConfirmedAt: plan.hit,
      voidedAt: plan.hit,
      completedAt: null,
    },
  });
  await prisma.mentorship.update({
    where: { id: plan.mentorshipId },
    data: { sessionsRefunded: 3 },
  });
  await refundOnRows({ paymentId: plan.paymentId, amountPaise: 3 * SHARE });

  const incidentId = await declareOver(plan.hit, plan.host.userId);
  await settlePlatformIncidentForOne(incidentId);

  expect(await refundedPaise(plan.paymentId)).toBe(3 * SHARE);
});
