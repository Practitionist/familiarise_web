/**
 * @vitest-environment node
 */

// #1569 A-10 — ops may un-void a session only while nothing was paid for it.
import { beforeEach, expect, it, vi } from "vitest";
vi.mock("../../lib/prisma", () => ({ __esModule: true, default: {} }));
vi.mock("../../lib/booking/class-sessions", () => ({
  onClassSessionVoided: vi.fn(),
  // No make-up was offered for these sessions.
  cancelUnstartedMakeUp: vi.fn(async function () {
    return { cancelled: false, bells: [] };
  }),
}));
const stageNotices = vi.hoisted(() =>
  vi.fn(async function (..._a: unknown[]) {
    return {
      bells: [],
      emails: [],
    };
  }),
);
vi.mock("../../lib/booking/outcome-notices", () => ({
  prepareReviewedOutcomeNotices: vi.fn(),
  stageOutcomeNotices: (...a: unknown[]) => stageNotices(...a),
}));

// An operator's expert absent on a live paid consultation runs the no-show claim.
const claimNoShow = vi.hoisted(() =>
  vi.fn(async function (..._a: unknown[]) {
    return { held: null };
  }),
);
const settleClaim = vi.hoisted(() =>
  vi.fn(async function (..._a: unknown[]) {
    return { refunded: true };
  }),
);
vi.mock("../../lib/booking/expert-no-show", async () => ({
  ...(await vi.importActual<typeof import("../../lib/booking/expert-no-show")>(
    "../../lib/booking/expert-no-show",
  )),
  readOperatorNoShowClaim: vi.fn(async function () {
    return {
      claim: { consultationId: "cons-1" },
    };
  }),
  claimNoShowTx: (...a: unknown[]) => claimNoShow(...a),
  settleClaimedNoShow: (...a: unknown[]) => settleClaim(...a),
}));
const flushNotices = vi.hoisted(() =>
  vi.fn(async (..._a: unknown[]) => undefined),
);
vi.mock("../../lib/novu/stage-then-attempt", () => ({
  flushNotificationsAfter: (...a: unknown[]) => flushNotices(...a),
}));

import { setSessionOutcome } from "@/lib/backoffice/session-outcomes";
import type { Tx } from "@/lib/prisma";

/** The session's own refund, as the refund table holds it. */
const SESSION_REFUND = {
  paymentId: "pay-1",
  dedupeKey: "occ:occ-1:pay:pay-1",
  amountPaise: 10_000,
  metadata: null,
};

const voidedTx = (refund: typeof SESSION_REFUND | null) =>
  ({
    appointmentOccurrence: {
      findUnique: async () => ({
        id: "occ-1",
        appointmentId: "apt-1",
        ordinal: 3,
        startsAt: new Date("2026-09-01T10:00:00Z"),
        endsAt: new Date("2026-09-01T11:00:00Z"),
        completionStatus: "VOIDED",
        outcome: "CUT_SHORT",
        seatsSettledAt: null,
        deletedAt: null,
        isTentative: false,
        appointment: { classId: "cls-1" },
      }),
      findFirst: async () => null,
    },
    // The booking's payment lock.
    $queryRaw: async () => [],
    // The class's tranche lock.
    $executeRaw: async () => 0,
    refund: { findMany: async () => (refund ? [refund] : []) },
    payment: { findMany: async () => [] },
  }) as unknown as Tx;

beforeEach(() => vi.clearAllMocks());

it("refuses to overturn a void once an occ: refund exists (409)", async () => {
  const tx = voidedTx(SESSION_REFUND);
  await expect(
    setSessionOutcome(tx, {
      occurrenceId: "occ-1",
      outcome: "HELD",
      actorUserId: "ops-1",
    }),
  ).rejects.toMatchObject({ code: "OUTCOME_SETTLED", httpStatus: 409 });
});

// #1834 — VOIDED → UNVERIFIED is not in the transition map, so the door refuses it.
it("refuses an outcome whose status move the transition map forbids", async () => {
  await expect(
    setSessionOutcome(voidedTx(null), {
      occurrenceId: "occ-1",
      outcome: "INCONCLUSIVE",
      actorUserId: "ops-1",
    }),
  ).rejects.toMatchObject({ code: "TRANSITION_NOT_ALLOWED", httpStatus: 409 });
});

const completedTx = (outcome: "LEARNER_ABSENT" | "HELD") =>
  ({
    appointmentOccurrence: {
      findUnique: async () => ({
        id: "occ-1",
        appointmentId: "apt-1",
        ordinal: 1,
        startsAt: new Date("2026-09-01T10:00:00Z"),
        endsAt: new Date("2026-09-01T11:00:00Z"),
        completionStatus: "COMPLETED",
        outcome,
        seatsSettledAt: null,
        deletedAt: null,
        isTentative: false,
        appointment: { classId: null, mentorship: null },
      }),
      updateMany: async () => ({ count: 1 }),
    },
  }) as unknown as Tx;

const notices = { entityRef: "appointment:apt-1", bells: [], emails: null };

it.each([
  ["a negative verdict ops overturn", 1, "LEARNER_ABSENT", "HELD"],
  ["a non-negative verdict", 0, "HELD", "LEARNER_ABSENT"],
] as const)(
  "%s stages the reviewed notice %i time(s), in the overturn's transaction",
  async (_label, times, stored, to) => {
    const tx = completedTx(stored);
    await setSessionOutcome(tx, {
      occurrenceId: "occ-1",
      outcome: to,
      actorUserId: "ops-1",
      review: { from: stored, notices: notices as never },
    });
    expect(stageNotices.mock.calls).toEqual(
      Array.from({ length: times }, () => [tx, notices]),
    );
  },
);

it("refuses the overturn when the verdict under the lock is not the one the door read, writing and staging nothing", async () => {
  // The door read HELD and rendered no notice; another operator made it learner absent since.
  const updateMany = vi.fn(async function () {
    return { count: 1 };
  });
  const tx = completedTx("LEARNER_ABSENT");
  Object.assign(tx.appointmentOccurrence, { updateMany });

  await expect(
    setSessionOutcome(tx, {
      occurrenceId: "occ-1",
      outcome: "HELD",
      actorUserId: "ops-1",
      review: { from: "HELD", notices: null },
    }),
  ).rejects.toMatchObject({ code: "SESSION_MOVED", httpStatus: 409 });

  expect(updateMany).not.toHaveBeenCalled();
  expect(stageNotices).not.toHaveBeenCalled();
});

it("an expert absent that runs the no-show claim stages the reviewed notice with the claim, and sends it after the claim's own refund drive", async () => {
  // A parked consultation session whose learner absence both sides were told of.
  const tx = {
    appointmentOccurrence: {
      findUnique: async () => ({
        id: "occ-1",
        appointmentId: "apt-1",
        ordinal: 1,
        startsAt: new Date("2026-09-01T10:00:00Z"),
        endsAt: new Date("2026-09-01T11:00:00Z"),
        completionStatus: "UNVERIFIED",
        outcome: "LEARNER_ABSENT",
        outcomeConfirmedAt: null,
        seatsSettledAt: null,
        deletedAt: null,
        isTentative: false,
        appointment: {
          classId: null,
          organizationId: null,
          mentorship: null,
          consultation: { consultationPlan: { expertProfileId: "cp-1" } },
        },
      }),
      updateMany: async () => ({ count: 1 }),
    },
  } as unknown as Tx;

  const result = await setSessionOutcome(tx, {
    occurrenceId: "occ-1",
    outcome: "HOST_ABSENT",
    actorUserId: "ops-1",
    review: { from: "LEARNER_ABSENT", notices: notices as never },
  });

  expect(claimNoShow).toHaveBeenCalledTimes(1);
  expect(stageNotices.mock.calls).toEqual([[tx, notices]]);
  expect(flushNotices).not.toHaveBeenCalled();
  await result.afterCommit?.();
  expect(settleClaim).toHaveBeenCalledTimes(1);
  expect(flushNotices).toHaveBeenCalledWith(
    {
      bells: [],
      emails: [{ rows: [], emailType: "SESSION_OUTCOME_REVIEWED" }],
    },
    "session.set-outcome",
  );
  expect(settleClaim.mock.invocationCallOrder[0]).toBeLessThan(
    flushNotices.mock.invocationCallOrder[0],
  );
});
