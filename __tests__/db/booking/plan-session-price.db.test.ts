/**
 * Single sessions of a closed plan refunded one by one, on real Postgres: each keeps one price whatever the order, the
 * staff limit judges the same figure as the ruling sends, and all of them together return exactly what was paid.
 */
import { expect, it, vi } from "vitest";
import "./harness-cancel-route";
import "./harness-incident-walk";
vi.mock("../../../lib/email/render", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).markupEmailMock(),
);
// The reviewed notice is not this suite's subject.
vi.mock("../../../lib/booking/outcome-notices", async () => ({
  ...(await vi.importActual<
    typeof import("../../../lib/booking/outcome-notices")
  >("../../../lib/booking/outcome-notices")),
  prepareReviewedOutcomeNotices: async () => null,
}));
import prisma from "../../../lib/prisma";
import { seedUser } from "../seed";
import { overturnSessionOutcome } from "../../../lib/backoffice/session-outcomes";
import { sessionRefundCharges } from "../../../lib/backoffice/session-refund-charges";
import { settlePlatformIncidentForOne } from "../../../scripts/appointments/settle-platform-incidents";
import { HOUR_MS } from "./harness";
import { learnerCancels } from "./harness-class-series";
import { declareOver } from "./harness-incident";
import { seedHalfHeldPlan } from "./harness-outage-plan";
import { seedLivePlan } from "./harness-plan-sessions";
import { refundedPaise, refundOnRowsEachTest } from "./harness-refunds";

refundOnRowsEachTest();

const DAY_MS = 24 * HOUR_MS;
type Ruling = "HOST_ABSENT" | "PLATFORM_OUTAGE";

/** Staff rule the session; answers what the limits were asked to judge and what the ruling sent. */
async function rules(paymentId: string, occurrenceId: string, outcome: Ruling) {
  const before = await refundedPaise(paymentId);
  const judged = await sessionRefundCharges(prisma, occurrenceId, outcome);
  await overturnSessionOutcome({
    occurrenceId,
    outcome,
    actorUserId: (await seedUser("ADMIN")).userId,
  });
  return {
    judged: judged.reduce((sum, c) => sum + c.newPaise, 0),
    sent: (await refundedPaise(paymentId)) - before,
  };
}

it("₹36,000.23 for 24 sessions of an ended plan, all ruled missed one by one: ₹1,500 each, the last session ₹1,500.23", async () => {
  const PAID = 3_600_023;
  const plan = await seedLivePlan(
    Array.from(
      { length: 24 },
      (_, i) => new Date(Date.now() - (25 - i) * 7 * DAY_MS),
    ),
    PAID,
  );
  await prisma.appointmentOccurrence.updateMany({
    where: { appointmentId: plan.appointmentId },
    data: { completionStatus: "COMPLETED", outcome: "HELD" },
  });
  await prisma.mentorship.update({
    where: { id: plan.mentorshipId },
    data: { status: "COMPLETED" },
  });

  // Not in order: the last session is ruled in the middle.
  const last = plan.occurrenceIds[23];
  const others = plan.occurrenceIds.slice(0, 23);
  for (const id of [...others.slice(12), last, ...others.slice(0, 12)]) {
    const price = id === last ? 150_023 : 150_000;
    expect(await rules(plan.paymentId, id, "HOST_ABSENT")).toEqual({
      judged: price,
      sent: price,
    });
  }
  expect(await refundedPaise(plan.paymentId)).toBe(PAID);
}, 120_000);

/** A ₹6,000.03 plan of four: sessions 1 and 2 held, and the learner's cancel refunds the two never placed. */
async function cancelledHalfway() {
  const PAID = 600_003;
  const plan = await seedHalfHeldPlan(new Date(Date.now() + 7 * DAY_MS), PAID);
  expect((await learnerCancels(plan.learner, plan.appointmentId)).status).toBe(
    200,
  );
  expect(await refundedPaise(plan.paymentId)).toBe(300_001);
  return { ...plan, PAID };
}

it.each([
  ["the last session first", [1, 0], [150_003, 149_999]],
  ["the first session first", [0, 1], [150_000, 150_002]],
] as const)(
  "both held sessions of a ₹6,000.03 plan the learner cancelled, %s, bring back every paisa by either ruling",
  async (_label, order, prices) => {
    for (const outcome of ["HOST_ABSENT", "PLATFORM_OUTAGE"] as const) {
      const plan = await cancelledHalfway();
      // A session recorded as held can only be ruled missed by the expert; one waiting for a person, either.
      if (outcome === "PLATFORM_OUTAGE") {
        await prisma.appointmentOccurrence.updateMany({
          where: { appointmentId: plan.appointmentId },
          data: { completionStatus: "UNVERIFIED", outcome: "INCONCLUSIVE" },
        });
      }
      for (const [i, session] of order.entries()) {
        expect(
          await rules(plan.paymentId, plan.occurrenceIds[session], outcome),
        ).toEqual({ judged: prices[i], sent: prices[i] });
      }
      expect(await refundedPaise(plan.paymentId)).toBe(plan.PAID);
    }
  },
);

it("a declared outage over each held session brings back every paisa too", async () => {
  const plan = await cancelledHalfway();
  for (const at of [plan.hit, new Date(plan.hit.getTime() + 7 * DAY_MS)]) {
    await settlePlatformIncidentForOne(await declareOver(at, plan.host.userId));
  }
  expect(await refundedPaise(plan.paymentId)).toBe(plan.PAID);
});
