/**
 * A plan no-show's confirmation racing the learner's return and the expert's
 * drop on the same plan, on real Postgres with two connections. Each writes
 * `planEndsAt`; neither may lose the other's 7 days. Whichever writes first,
 * the plan ends up extended twice and the strike is written once: a return or
 * drop behind the confirmation's row lock retries on its serialization
 * failure, and a confirmation behind theirs misses its compare-and-set, rolls
 * back and applies on the next run.
 */
import { expect, it, vi } from "vitest";
import "./harness-cancel-route.vt";

vi.mock("../../../lib/novu/stage-then-attempt", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).noFlushMock(),
);
// React Email's renderer needs ESM dynamic import, which jest lacks; the staged row is what is pinned.
vi.mock("../../../lib/email/render", () => ({
  __esModule: true,
  renderEmail: async () => ({ html: "<p>rendered</p>", text: "rendered" }),
}));
// Both writers reach their transactions, so Postgres alone orders them.
vi.mock("../../../utils/appointmentlock", async () => ({
  ...(await vi.importActual<typeof import("../../../utils/appointmentlock")>(
    "../../../utils/appointmentlock",
  )),
  withAppointmentLock: (_id: string, fn: (lock: unknown) => unknown) => fn({}),
}));
/** Runs once inside the next return's or drop's transaction, after its write to the plan. */
const mockAfterPlanWrite = vi.hoisted(() => ({
  current: null as null | (() => Promise<void>),
}));
const mockRunAfterPlanWrite = await vi.hoisted(async () => async () => {
  const hook = mockAfterPlanWrite.current;
  mockAfterPlanWrite.current = null;
  await hook?.();
});
// The return's first step after its plan write.
vi.mock("../../../lib/email/senders/booking", async () => {
  const actual = await vi.importActual<
    typeof import("../../../lib/email/senders/booking")
  >("../../../lib/email/senders/booking");
  return {
    ...actual,
    stageAppointmentCancelledEmail: async (
      ...args: Parameters<typeof actual.stageAppointmentCancelledEmail>
    ) => {
      await mockRunAfterPlanWrite();
      return actual.stageAppointmentCancelledEmail(...args);
    },
  };
});
// The drop's first step after its plan write.
vi.mock("../../../lib/booking/plan-session-notices", async () => {
  const actual = await vi.importActual<
    typeof import("../../../lib/booking/plan-session-notices")
  >("../../../lib/booking/plan-session-notices");
  return {
    ...actual,
    stagePlanSessionNotices: async (
      ...args: Parameters<typeof actual.stagePlanSessionNotices>
    ) => {
      await mockRunAfterPlanWrite();
      return actual.stagePlanSessionNotices(...args);
    },
  };
});

import prisma from "../../../lib/prisma";
import { confirmSessionOutcome } from "../../../lib/backoffice/session-outcomes";
import { returnSessionToPlan } from "../../../lib/booking/session-return";
import { dropSessionToPlan } from "../../../lib/booking/session-drop";
import { waitForLockWaiters } from "../seed";
import { HOUR_MS } from "./harness";
import { confirmedAt, settledRoomWithStay } from "./harness-verdicts";
import {
  planAfter,
  seedLivePlan,
  type LivePlan,
} from "./harness-plan-sessions";

const hoursAgo = (hours: number) =>
  new Date(Math.floor((Date.now() - hours * HOUR_MS) / HOUR_MS) * HOUR_MS);
const hoursAhead = (hours: number) =>
  new Date(Math.ceil((Date.now() + hours * HOUR_MS) / HOUR_MS) * HOUR_MS);

/** Sessions 1 to 3 held, session 4 missed with its window closed, session 5 two days ahead. */
async function seedRace() {
  const plan = await seedLivePlan([
    ...[24 * 21, 24 * 14, 24 * 7, 52].map(hoursAgo),
    hoursAhead(48),
  ]);
  const [, , , missed, ahead] = plan.occurrenceIds;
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
  await settledRoomWithStay(missed, plan.learner.userId, hoursAgo(50));
  return { plan, missed, ahead };
}

const RACERS: Record<
  string,
  (plan: LivePlan, occurrenceId: string) => Promise<unknown>
> = {
  "the learner's return": (plan, occurrenceId) =>
    returnSessionToPlan({
      appointmentId: plan.appointmentId,
      occurrenceId,
      actorUserId: plan.learner.userId,
      learnerProfileId: plan.learner.learnerProfileId,
    }),
  "the expert's drop": (plan, occurrenceId) =>
    dropSessionToPlan({
      appointmentId: plan.appointmentId,
      occurrenceId,
      actorUserId: plan.host.userId,
      expertProfileId: plan.host.expertProfileId,
      acceptsStrike: false,
    }),
};

/** A gate the test opens, and a signal the held side has written. */
function gates() {
  let open!: () => void;
  let wrote!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  const written = new Promise<void>((resolve) => (wrote = resolve));
  return { open, opened, wrote, written };
}

/** Ops Confirm of the missed session in its own transaction. */
const confirm = (occurrenceId: string) =>
  prisma.$transaction((tx) =>
    confirmSessionOutcome(tx, { occurrenceId, outcome: "HOST_ABSENT" }),
  );

it.each(Object.keys(RACERS))(
  "a confirmation that writes first holds %s behind its row lock, which then extends from the reopened end",
  async (racer) => {
    const { plan, missed, ahead } = await seedRace();
    const gate = gates();
    const confirming = prisma.$transaction(
      async (tx) => {
        const done = await confirmSessionOutcome(tx, {
          occurrenceId: missed,
          outcome: "HOST_ABSENT",
        });
        gate.wrote();
        await gate.opened;
        return done;
      },
      { timeout: 20_000 },
    );
    await gate.written;

    const racing = RACERS[racer](plan, ahead);
    await waitForLockWaiters(1);
    gate.open();
    await Promise.all([confirming, racing]);

    expect(await confirmedAt(missed)).not.toBeNull();
    expect(await planAfter(plan)).toMatchObject({
      extendedDays: 14,
      strikes: ["CONSULTANT_NO_SHOW"],
    });
  },
);

it.each(Object.keys(RACERS))(
  "%s that writes first makes the confirmation's compare-and-set miss: it rolls back, and the next one extends from the moved end",
  async (racer) => {
    const { plan, missed, ahead } = await seedRace();
    const gate = gates();
    mockAfterPlanWrite.current = async () => {
      gate.wrote();
      await gate.opened;
    };
    const racing = RACERS[racer](plan, ahead);
    await gate.written;

    const confirming = confirm(missed).catch((error: unknown) => error);
    await waitForLockWaiters(1);
    gate.open();
    await racing;

    expect(await confirming).toMatchObject({ code: "SESSION_MOVED" });
    expect(await confirmedAt(missed)).toBeNull();
    expect(await planAfter(plan)).toMatchObject({
      extendedDays: 7,
      strikes: [],
    });

    await confirm(missed);

    expect(await planAfter(plan)).toMatchObject({
      extendedDays: 14,
      strikes: ["CONSULTANT_NO_SHOW"],
    });
  },
);
