/**
 * @vitest-environment node
 */

/**
 * A mentorship's earnings tranches are delivery-enforced
 * escrow. The completion path stamps `holdUntilAt` on every tranche whose cycle
 * is now delivered in full and on nothing beyond it; a cancellation stamps
 * whatever is still unstamped so the value the refund leaves behind can pay
 * out, and the refund then consumes the newest tranches first.
 */

import { describe, expect, it, vi, type Mock } from "vitest";
vi.mock("../../lib/novu/client", () => ({
  __esModule: true,
  isNovuConfigured: () => true,
  getNovuClient: () => {
    throw new Error("never sent in-tx");
  },
}));
vi.mock("@sentry/nextjs", () => ({
  __esModule: true,
  captureException: vi.fn(),
  captureMessage: vi.fn(),
}));
vi.mock("../../lib/prisma", () => ({ __esModule: true, default: {} }));
// A closed cycle's email is pinned in subscription-cycle-bell; here it stages nothing.
vi.mock("../../lib/email/senders/booking", () => ({
  stageMentorshipLifecycleEmailOrAbort: async () => [],
}));

import {
  lockPlanTranches,
  settleMentorshipCycle,
  stampTranchesOnCancel,
  redateTranchesAfterVoid,
} from "../../lib/booking/mentorship-cycle";
import { allocateCycleClawback } from "../../lib/payments/payouts/earnings-reversal";

const HOUR = 60 * 60 * 1000;
const NOW = new Date("2026-03-30T10:00:00.000Z");
const HOLD_HOURS = 168;

function row(index: number, completionStatus: string) {
  const startsAt = new Date(NOW.getTime() - (12 - index) * 24 * HOUR);
  return {
    startsAt,
    endsAt: new Date(startsAt.getTime() + HOUR),
    completionStatus,
    isTentative: false,
    deletedAt: null,
  };
}

/** A 12-session plan at 4 per week: three tranches of 4. */
function wrapperWith(statuses: string[], sessionsRefunded = 0) {
  return {
    organizationId: null,
    payments: [{ id: "pay-1" }],
    mentorship: {
      id: "sub-1",
      status: "APPROVED",
      sessionsTotal: 12,
      sessionsRefunded,
      schedulingPeriodStartsAt: new Date("2026-03-02T00:00:00.000Z"),
      schedulingTimezone: "UTC",
      requestedBy: { userId: "learner-user" },
      mentorshipPlan: {
        title: "Intensive",
        totalSessions: 12,
        sessionsPerWeek: 4,
        durationInMonths: 3,
        expertProfile: { user: { name: "Asha" } },
      },
    },
    occurrences: statuses.map((status, i) => row(i, status)),
  };
}

/** One payee; tenured unless `firstPaidAt` says otherwise (the new-expert hold). */
function makeTx(
  statuses: string[],
  firstPaidAt = new Date("2020-01-01"),
  sessionsRefunded = 0,
) {
  const updateMany = vi.fn().mockResolvedValue({ count: 1 });
  const tx = {
    $executeRaw: vi.fn().mockResolvedValue(1),
    $queryRaw: vi.fn().mockResolvedValue([]),
    appointment: {
      findUnique: vi
        .fn()
        .mockResolvedValue(wrapperWith(statuses, sessionsRefunded)),
    },
    expertEarnings: {
      updateMany,
      // The read of released shares (its `AND`) finds none here; take-back-released.test.ts covers those.
      findMany: vi.fn(async ({ where }: { where: object }) =>
        "AND" in where ? [] : [{ expertProfileId: "cp-1" }],
      ),
      findFirst: vi.fn().mockResolvedValue({ createdAt: firstPaidAt }),
      aggregate: vi.fn().mockResolvedValue({
        _sum: { expertSharePaise: 9e9, refundedSharePaise: 0 },
      }),
    },
    notificationOutbox: {
      upsert: vi.fn().mockResolvedValue({
        id: "outbox-1",
        transactionId: "t",
        workflowId: "mentorship-renewed",
        kind: "SINGLE",
        recipients: ["learner-user"],
        payload: {},
        attempts: 0,
        status: "PENDING",
      }),
    },
    orgMembership: { findMany: vi.fn().mockResolvedValue([]) },
    // The plan week's notice claim: won unless a test says otherwise.
    idempotencyRecord: {
      createMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    user: { findUnique: vi.fn().mockResolvedValue(null) },
  };
  return { tx, updateMany };
}

const completed = (n: number) => Array<string>(n).fill("COMPLETED");

function stampCall(updateMany: Mock) {
  expect(updateMany).toHaveBeenCalledTimes(1);
  return updateMany.mock.calls[0][0] as {
    where: { cycleOrdinal: { lte: number }; holdUntilAt: null };
    data: { holdUntilAt: Date };
  };
}

it("the plan's tranche lock is one advisory lock keyed on the appointment", async () => {
  const tx = { $executeRaw: vi.fn().mockResolvedValue(1) };
  await lockPlanTranches(tx as never, "apt-1");
  const [sql, key] = tx.$executeRaw.mock.calls[0] as [string[], string];
  expect(sql.join("?")).toContain("pg_advisory_xact_lock(");
  expect(key).toBe("plan-tranches:apt-1");
});

it.each([
  ["a completion", settleMentorshipCycle],
  ["a void", redateTranchesAfterVoid],
])(
  "%s takes no lock of its own: its caller holds the plan's tranche lock",
  async (_label, write) => {
    const { tx } = makeTx(completed(4));
    const organizationEarnings = {
      findMany: vi.fn().mockResolvedValue([]),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    };
    await write({ ...tx, organizationEarnings } as never, {
      appointmentId: "apt-1",
      now: NOW,
    });

    expect(tx.$executeRaw).not.toHaveBeenCalled();
  },
);

it("the 4th completion stamps tranche 0 only, anchored on that session's end plus the hold", async () => {
  const { tx, updateMany } = makeTx(completed(4));
  await settleMentorshipCycle(tx as never, {
    appointmentId: "apt-1",
    now: NOW,
  });

  const call = stampCall(updateMany);
  expect(call.where.cycleOrdinal).toEqual({ lte: 0 });
  expect(call.where.holdUntilAt).toBeNull();
  const fourthEnd = row(3, "COMPLETED").endsAt.getTime();
  expect(call.data.holdUntilAt).toEqual(
    new Date(fourthEnd + HOLD_HOURS * HOUR),
  );
});

it.each([
  ["four held sessions date tranche 0", completed(4), 1],
  [
    "a session the expert dropped is not delivered: three held and one dropped date nothing",
    [...completed(3), "CANCELLED"],
    0,
  ],
] as const)("%s", async (_label, statuses, stamps) => {
  const { tx, updateMany } = makeTx([...statuses]);
  await settleMentorshipCycle(tx as never, {
    appointmentId: "apt-1",
    now: NOW,
  });
  expect(updateMany).toHaveBeenCalledTimes(stamps);
});

it("a new expert's tranche waits the extra new-expert days", async () => {
  const { tx, updateMany } = makeTx(completed(4), new Date());
  await settleMentorshipCycle(tx as never, {
    appointmentId: "apt-1",
    now: NOW,
  });

  const fourthEnd = row(3, "COMPLETED").endsAt.getTime();
  expect(stampCall(updateMany).data.holdUntilAt).toEqual(
    new Date(fourthEnd + HOLD_HOURS * HOUR + 3 * 24 * HOUR),
  );
});

it("the 8th completion stamps up to tranche 1; the 3rd stamps nothing", async () => {
  const eighth = makeTx(completed(8));
  await settleMentorshipCycle(eighth.tx as never, {
    appointmentId: "apt-1",
    now: NOW,
  });
  expect(stampCall(eighth.updateMany).where.cycleOrdinal).toEqual({ lte: 1 });

  const third = makeTx(completed(3));
  await settleMentorshipCycle(third.tx as never, {
    appointmentId: "apt-1",
    now: NOW,
  });
  expect(third.updateMany).not.toHaveBeenCalled();
});

it.each([
  [0, 1],
  [2, 2],
])(
  "10 completions with %i sessions refunded stamp up to tranche %i",
  async (sessionsRefunded, lastTranche) => {
    // 12 at 4 a week: refunding 2 leaves the buyer 10, so the 10th delivery
    // matures the part of tranche 2 the refund did not claw back.
    const { tx, updateMany } = makeTx(
      completed(10),
      new Date("2020-01-01"),
      sessionsRefunded,
    );
    await settleMentorshipCycle(tx as never, {
      appointmentId: "apt-1",
      now: NOW,
    });
    expect(stampCall(updateMany).where.cycleOrdinal).toEqual({
      lte: lastTranche,
    });
  },
);

it("the final completion stamps the last tranche even though no bell is due", async () => {
  const { tx, updateMany } = makeTx(completed(12));
  const staged = await settleMentorshipCycle(tx as never, {
    appointmentId: "apt-1",
    now: NOW,
  });
  expect(stampCall(updateMany).where.cycleOrdinal).toEqual({ lte: 2 });
  expect(staged).toEqual({ bells: [], emails: [] });
});

describe("a void on a plan", () => {
  const unreleased = {
    paymentId: { in: ["pay-1"] },
    holdUntilAt: { not: null },
    OR: [
      { status: { in: ["PENDING", "PENDING_TRUST"] } },
      { status: "HELD", preHoldStatus: { in: ["PENDING", "PENDING_TRUST"] } },
    ],
  };
  const cleared = (where: object) => [[{ where, data: { holdUntilAt: null } }]];
  /** A full hold from the end of the session at `index`. */
  const heldFrom = (index: number) =>
    new Date(row(index, "COMPLETED").endsAt.getTime() + HOLD_HOURS * HOUR);
  const redated = (ordinals: number[], index: number) => [
    {
      where: {
        ...unreleased,
        cycleOrdinal: { in: ordinals },
        expertProfileId: "cp-1",
      },
      data: { holdUntilAt: heldFrom(index) },
    },
  ];

  async function unstampOn(statuses: string[], planStatus = "APPROVED") {
    const { tx, updateMany } = makeTx(statuses);
    const wrapper = wrapperWith(statuses);
    tx.appointment.findUnique.mockResolvedValue({
      ...wrapper,
      mentorship: { ...wrapper.mentorship, status: planStatus },
    });
    const orgUpdateMany = vi.fn().mockResolvedValue({ count: 1 });
    await redateTranchesAfterVoid(
      {
        ...tx,
        organizationEarnings: {
          findMany: async () => [],
          updateMany: orgUpdateMany,
        },
      } as never,
      { appointmentId: "apt-1", now: NOW },
    );
    return { updateMany, orgUpdateMany };
  }

  it("that leaves 7 of 8 delivered un-stamps every unreleased tranche above 0 and the organisation earning, and dates tranche 0 from the 4th session left", async () => {
    const { updateMany, orgUpdateMany } = await unstampOn([
      ...completed(7),
      "VOIDED",
    ]);
    // BATCHED and PAID are outside the status filter, so a share the bank has keeps its date.
    expect(updateMany.mock.calls).toEqual([
      ...cleared({ ...unreleased, cycleOrdinal: { gt: 0 } }),
      redated([0], 3),
    ]);
    expect(orgUpdateMany.mock.calls).toEqual(cleared(unreleased));
  });

  it("that leaves every session delivered dates each tranche and the organisation earning from the session that matured it", async () => {
    const { updateMany, orgUpdateMany } = await unstampOn([
      ...completed(12),
      "VOIDED",
    ]);
    expect(updateMany.mock.calls).toEqual([
      ...cleared({ ...unreleased, cycleOrdinal: { gt: 2 } }),
      redated([0], 3),
      redated([1], 7),
      redated([2], 11),
    ]);
    expect(orgUpdateMany.mock.calls).toEqual([
      [{ where: unreleased, data: { holdUntilAt: heldFrom(11) } }],
    ]);
  });

  it("that has ended un-stamps nothing", async () => {
    const { updateMany, orgUpdateMany } = await unstampOn(
      [...completed(7), "VOIDED"],
      "CANCELLED",
    );
    expect(updateMany).not.toHaveBeenCalled();
    expect(orgUpdateMany).not.toHaveBeenCalled();
  });
});

it("cancel after 6: tranche 0 matured and untouched, tranche 1 keeps a stamped remainder, tranche 2 is consumed whole", async () => {
  // Delivered: 6 of 12. The completion path stamped tranche 0 at the 4th;
  // tranches 1 and 2 are still NULL when the buyer cancels.
  const { tx, updateMany } = makeTx(completed(6));
  await stampTranchesOnCancel(tx as never, { paymentId: "pay-1", now: NOW });
  const cancel = updateMany.mock.calls[0][0] as {
    where: Record<string, unknown>;
    data: { holdUntilAt: Date };
  };
  expect(cancel.where).toEqual({
    paymentId: "pay-1",
    expertProfileId: "cp-1",
    cycleOrdinal: { not: null },
    holdUntilAt: null,
    OR: [
      { status: { in: ["PENDING", "PENDING_TRUST"] } },
      { status: "HELD", preHoldStatus: { in: ["PENDING", "PENDING_TRUST"] } },
    ],
  });
  expect(cancel.data.holdUntilAt).toEqual(
    new Date(NOW.getTime() + HOLD_HOURS * HOUR),
  );

  // The refund returns the 6 undelivered sessions: half the pool. The newest
  // tranche goes first, so tranche 2 (4 sessions) is consumed whole and
  // tranche 1 gives up 2 of its 4; tranche 0, delivered in full, is untouched.
  const pool = 12_000;
  const tranches = [0, 1, 2].map((k) => ({
    id: `t${k}`,
    cycleOrdinal: k,
    expertSharePaise: pool / 3,
    refundedSharePaise: 0,
    status: "PENDING",
    holdUntilAt: cancel.data.holdUntilAt,
  }));
  expect(allocateCycleClawback(tranches, pool / 2)).toEqual([
    { id: "t2", absorbPaise: 4_000 },
    { id: "t1", absorbPaise: 2_000 },
  ]);
});
