/**
 * An expert's no-show on a plan session through every door that confirms it, on
 * real Postgres: a ₹6,000 plan of 4 sessions whose expert missed session 4 gets
 * one strike, a plan end 7 days later and one notice to each side, whichever
 * door confirms first, and every door run again changes nothing. An operator's
 * later overturn keeps the strike and the days, as the consultation path keeps its strike.
 */
jest.mock("../../../lib/novu", () =>
  jest.requireActual("../../fixtures/noop-module").noopModule(),
);
jest.mock("../../../lib/novu/stage-then-attempt", () =>
  jest.requireActual("./harness-edges").noFlushMock(),
);
// React Email's renderer needs ESM dynamic import, which jest lacks; the staged row is what is pinned.
jest.mock("../../../lib/email/render", () => ({
  __esModule: true,
  renderEmail: async () => ({ html: "<p>rendered</p>", text: "rendered" }),
}));
// The reviewed notice is not this suite's subject, and its renderer needs --experimental-vm-modules under Jest.
jest.mock("../../../lib/booking/outcome-notices", () => ({
  ...jest.requireActual("../../../lib/booking/outcome-notices"),
  prepareReviewedOutcomeNotices: async () => null,
}));

import prisma from "../../../lib/prisma";
import { confirmClosedOutcomes } from "../../../lib/booking/session-outcome-sweep";
import {
  confirmSessionOutcome,
  overturnSessionOutcome,
} from "../../../lib/backoffice/session-outcomes";
import { HOUR_MS, seedConsultee } from "./harness";
import { confirmedAt, settledRoomWithStay } from "./harness-verdicts";
import {
  planAfter,
  seedLivePlan,
  toldBothOnce,
  type LivePlan,
} from "./harness-plan-sessions";

const hoursAgo = (hours: number) =>
  new Date(Math.floor((Date.now() - hours * HOUR_MS) / HOUR_MS) * HOUR_MS);

/** Sessions 1 to 3 held; the expert missed session 4, recorded 49 hours ago with its report window closed. */
async function seedMissedFourth() {
  const plan = await seedLivePlan([24 * 21, 24 * 14, 24 * 7, 52].map(hoursAgo));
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
