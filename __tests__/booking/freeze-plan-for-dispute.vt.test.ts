/**
 * @vitest-environment node
 */

/**
 * The freeze a payment dispute puts on a plan: an open reschedule proposal is
 * closed at nobody's cost, the sessions placed ahead and the ones the proposal
 * had released go back to the plan in one write, both sides are told, and
 * nothing is spent from a strike record, a return allowance or a reschedule cap.
 */
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
const transitionOccurrenceCompletion = vi.hoisted(() =>
  vi.fn(async (..._a: unknown[]) => 3),
);
const transitionRescheduleRequest = vi.hoisted(() =>
  vi.fn(async (..._a: unknown[]) => undefined),
);
const settleParentAfterReschedule = vi.hoisted(() =>
  vi.fn(async (..._a: unknown[]) => undefined),
);
const stageNoticesForFreedWindows = vi.hoisted(() =>
  vi.fn(async function (..._a: unknown[]) {
    return {
      bells: [],
      emails: [],
    };
  }),
);
const stageBell = vi.hoisted(() =>
  vi.fn(async function (_tx: unknown, args: { recipients: string[] }) {
    return {
      id: `bell-${args.recipients[0]}`,
    };
  }),
);
const stageAppointmentCancelledEmail = vi.hoisted(() =>
  vi.fn(async (..._a: unknown[]) => []),
);

/** The transaction the poll's own freeze opens. */
const mockOwnTx: { current: unknown } = vi.hoisted(() => ({ current: null }));
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: (fn: (tx: unknown) => unknown) => fn(mockOwnTx.current),
  },
}));
vi.mock("@/lib/booking/transitions", () => ({
  LIVE_SUBSCRIPTION_STATUSES: ["APPROVED"],
  transitionOccurrenceCompletion: (...a: unknown[]) =>
    transitionOccurrenceCompletion(...a),
  transitionRescheduleRequest: (...a: unknown[]) =>
    transitionRescheduleRequest(...a),
}));
vi.mock("@/lib/booking/reschedule-restore", () => ({
  settleParentAfterReschedule: (...a: unknown[]) =>
    settleParentAfterReschedule(...a),
}));
vi.mock("@/lib/booking/backup-interest", () => ({
  stageNoticesForFreedWindows: (...a: unknown[]) =>
    stageNoticesForFreedWindows(...a),
  flushBackupInterestNotices: vi.fn(),
}));
vi.mock("@/lib/booking/participants", () => ({
  PAID_PARTICIPANT_STATUSES: undefined,
  releaseParticipant: vi.fn(),
}));
vi.mock("@/lib/booking/event-waitlist", () => ({
  stageSeatOpenedNotices: vi.fn(),
}));
vi.mock("@/lib/stream/access-revocation", () => ({
  persistSeatRevocationInTx: vi.fn(),
}));
vi.mock("@/lib/novu/stage-bell", () => ({
  stageBell: (tx: unknown, args: { recipients: string[] }) =>
    stageBell(tx, args),
}));
vi.mock("@/lib/novu/stage-then-attempt", () => ({
  flushNotificationsAfter: vi.fn(),
}));
vi.mock("@/lib/novu/humanize", () => ({
  DEFAULT_NOTIFICATION_TIMEZONE: "Asia/Kolkata",
  formatNotificationDateTime: (at: Date) => at.toISOString(),
  resolveRecipientTimezones: async () => new Map(),
}));
vi.mock("@/lib/novu/resolve-href", () => ({
  notificationHref: () => "/appointments",
  appointmentItemHref: (id: string) => `/appointments/${id}`,
}));
vi.mock("@/lib/email/senders/booking", () => ({
  stageAppointmentCancelledEmail: (...a: unknown[]) =>
    stageAppointmentCancelledEmail(...a),
}));

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Tx } from "@/lib/prisma";
import {
  ensurePlanFrozenForDispute,
  freezePlanForDispute,
} from "@/lib/booking/dispute-freeze";
import {
  DISPUTE_FREEZE_REASON,
  countedReleases,
} from "@/lib/booking/released-sessions";

const NOW = new Date("2027-03-20T00:00:00.000Z");
const at = vi.hoisted(
  () => (day: number) => new Date(Date.UTC(2027, 2, day, 10)),
);

const planWrapper = {
  id: "apt-1",
  organizationId: null,
  mentorship: {
    id: "sub-1",
    status: "APPROVED",
    requestedBy: { user: { id: "u-learner", name: "Learner" } },
    mentorshipPlan: {
      title: "Twelve weeks",
      expertProfile: { user: { id: "u-expert", name: "Expert" } },
    },
  },
};
const proposal = {
  id: "rr-1",
  appointmentId: "apt-1",
  createdAt: at(1),
  originStatus: "APPROVED",
  releasedOccurrenceIds: ["occ-released"],
  appointment: { consultationId: null, mentorshipId: "sub-1" },
};
const session = (id: string, day: number) => ({
  id,
  startsAt: at(day),
  endsAt: new Date(at(day).getTime() + 3_600_000),
  expertProfileId: "cp-1",
});

function frozenTx(world: {
  wrapper: unknown;
  proposal?: unknown;
  sessions?: unknown[];
  /** The plan's latest freeze mark, when a freeze was applied before. */
  mark?: { reason: string; createdAt: Date };
  /** The dispute the freeze acts for, as this transaction reads it; live unless set. */
  dispute?: { status: string } | null;
}) {
  const subscriptionUpdate = vi.fn();
  const writeMark = vi.fn(async function (_args: unknown) {
    return {};
  });
  const tx = {
    dispute: {
      findUnique: vi.fn(async () =>
        world.dispute === undefined
          ? { status: "NEEDS_RESPONSE" }
          : world.dispute,
      ),
    },
    bookingStatusHistory: {
      findFirst: vi.fn(async () => world.mark ?? null),
      create: writeMark,
    },
    payment: {
      findUnique: vi.fn(async function () {
        return { appointment: world.wrapper };
      }),
    },
    rescheduleRequest: {
      findFirst: vi.fn(async () => world.proposal ?? null),
    },
    appointmentOccurrence: {
      findMany: vi.fn(async () => world.sessions ?? []),
    },
    mentorship: { updateMany: subscriptionUpdate },
  } as unknown as Tx;
  return { tx, subscriptionUpdate, writeMark };
}
const freeze = (tx: Tx) =>
  freezePlanForDispute(tx, {
    paymentId: "pay-1",
    disputeRowId: "dispute-row-1",
    now: NOW,
  });

beforeEach(() => vi.clearAllMocks());

it("closes the open proposal at nobody's cost and returns every session ahead to the plan in one write", async () => {
  const { tx, subscriptionUpdate } = frozenTx({
    wrapper: planWrapper,
    proposal,
    sessions: [
      session("occ-released", 22),
      session("occ-a", 24),
      session("occ-b", 26),
    ],
  });

  const staged = await freeze(tx);

  expect(transitionRescheduleRequest).toHaveBeenCalledTimes(1);
  expect(transitionRescheduleRequest.mock.calls[0][1]).toEqual({
    where: { id: "rr-1" },
    to: "EXPIRED",
    reason: DISPUTE_FREEZE_REASON,
    // The note is what the reschedule caps read; no time is claimed restored.
    data: { resolutionNote: DISPUTE_FREEZE_REASON },
  });
  expect(settleParentAfterReschedule).toHaveBeenCalledTimes(1);
  expect(transitionOccurrenceCompletion).toHaveBeenCalledTimes(1);
  expect(transitionOccurrenceCompletion.mock.calls[0][1]).toMatchObject({
    where: {
      id: { in: ["occ-released", "occ-a", "occ-b"] },
      appointmentId: "apt-1",
    },
    to: "CANCELLED",
    fromIn: ["SCHEDULED", "RESCHEDULED"],
    reason: DISPUTE_FREEZE_REASON,
    actorUserId: null,
  });
  expect(stageNoticesForFreedWindows).toHaveBeenCalledTimes(1);
  // No return allowance or plan end is touched, and no other table is reached.
  expect(subscriptionUpdate).not.toHaveBeenCalled();

  expect(stageBell.mock.calls.map(([, args]) => args)).toMatchObject([
    {
      workflowId: "general-announcement",
      recipients: ["u-expert"],
      dedupeKey: "dispute-freeze:dispute-row-1:u-expert",
      payload: { content: expect.stringContaining("3 upcoming sessions") },
    },
    { recipients: ["u-learner"] },
  ]);
  expect(stageAppointmentCancelledEmail).toHaveBeenCalledTimes(1);
  expect(staged?.bells).toHaveLength(2);
});

it("leaves a mark of its start on the plan, so a verdict knows the plan was paused and since when", async () => {
  const { tx, writeMark } = frozenTx({ wrapper: planWrapper });

  await freeze(tx);

  expect(writeMark).toHaveBeenCalledTimes(1);
  expect(writeMark).toHaveBeenCalledWith({
    data: {
      entity: "MENTORSHIP",
      entityId: "sub-1",
      appointmentId: "apt-1",
      organizationId: null,
      fromStatus: "APPROVED",
      toStatus: "APPROVED",
      reason: "PAYMENT_DISPUTE_PAUSED",
      createdAt: NOW,
    },
  });
});

describe("applied again to a plan already paused", () => {
  const paused = { reason: "PAYMENT_DISPUTE_PAUSED", createdAt: at(10) };

  it("cancels nothing, writes no second mark and tells nobody", async () => {
    const { tx, writeMark } = frozenTx({ wrapper: planWrapper, mark: paused });

    expect(await freeze(tx)).toBeNull();
    expect(transitionOccurrenceCompletion).not.toHaveBeenCalled();
    expect(writeMark).not.toHaveBeenCalled();
    expect(stageBell).not.toHaveBeenCalled();
    expect(stageAppointmentCancelledEmail).not.toHaveBeenCalled();
  });

  it("returns a session placed since to the plan, still without a second notice to either side", async () => {
    const { tx, writeMark } = frozenTx({
      wrapper: planWrapper,
      mark: paused,
      sessions: [session("occ-late", 25)],
    });

    await freeze(tx);

    expect(transitionOccurrenceCompletion.mock.calls[0][1]).toMatchObject({
      where: { id: { in: ["occ-late"] } },
      to: "CANCELLED",
    });
    expect(writeMark).not.toHaveBeenCalled();
    expect(stageBell).not.toHaveBeenCalled();
    expect(stageAppointmentCancelledEmail).not.toHaveBeenCalled();
  });

  it("a plan that resumed since is paused afresh, with a new mark and a notice", async () => {
    const { tx, writeMark } = frozenTx({
      wrapper: planWrapper,
      mark: { reason: "PAYMENT_DISPUTE_RESUMED", createdAt: at(12) },
    });

    await freeze(tx);

    expect(writeMark).toHaveBeenCalledTimes(1);
    expect(stageBell).toHaveBeenCalledTimes(2);
  });
});

describe("the dispute is no longer live when the freeze reads it", () => {
  const placed = {
    wrapper: planWrapper,
    proposal,
    sessions: [session("occ-a", 24)],
  };
  const expectUntouched = (writeMark: Mock) => {
    expect(transitionRescheduleRequest).not.toHaveBeenCalled();
    expect(transitionOccurrenceCompletion).not.toHaveBeenCalled();
    expect(writeMark).not.toHaveBeenCalled();
    expect(stageBell).not.toHaveBeenCalled();
    expect(stageAppointmentCancelledEmail).not.toHaveBeenCalled();
    expect(stageNoticesForFreedWindows).not.toHaveBeenCalled();
  };

  it.each(["WON", "LOST", "CLOSED", "WARNING_CLOSED"])(
    "decided %s meanwhile: no session is cancelled, no proposal closed, no mark and no notice",
    async (status) => {
      const { tx, writeMark } = frozenTx({ ...placed, dispute: { status } });

      expect(await freeze(tx)).toBeNull();
      expectUntouched(writeMark);
    },
  );

  it("the poll read it open and the verdict committed first: its own freeze does nothing", async () => {
    const { tx, writeMark } = frozenTx({
      ...placed,
      dispute: { status: "WON" },
    });
    mockOwnTx.current = tx;

    await ensurePlanFrozenForDispute({
      paymentId: "pay-1",
      disputeRowId: "dispute-row-1",
    });

    expect((tx.dispute.findUnique as Mock).mock.calls[0][0]).toMatchObject({
      where: { id: "dispute-row-1" },
    });
    expectUntouched(writeMark);
  });
});

it("a plan that is no longer live is left alone", async () => {
  const { tx, writeMark } = frozenTx({
    wrapper: {
      ...planWrapper,
      mentorship: { ...planWrapper.mentorship, status: "CANCELLED" },
    },
  });

  expect(await freeze(tx)).toBeNull();
  expect(writeMark).not.toHaveBeenCalled();
});

it("with nothing placed: no session is cancelled, no email names one, and the notice carries no date", async () => {
  const { tx } = frozenTx({ wrapper: planWrapper });

  await freeze(tx);

  expect(transitionOccurrenceCompletion).not.toHaveBeenCalled();
  expect(stageAppointmentCancelledEmail).not.toHaveBeenCalled();
  const [, bell] = stageBell.mock.calls[0] as unknown as [
    unknown,
    { payload: { title: string; content: string } },
  ];
  expect(bell.payload.content).toMatch(/no session can be booked/i);
  expect(JSON.stringify(bell.payload)).not.toMatch(/\d{4}-\d{2}-\d{2}/);
});

describe("a consultation under a dispute", () => {
  it("keeps its session: the freeze writes nothing", async () => {
    const { tx } = frozenTx({
      wrapper: { ...planWrapper, mentorship: null },
    });

    expect(await freeze(tx)).toBeNull();
    expect(transitionOccurrenceCompletion).not.toHaveBeenCalled();
    expect(stageBell).not.toHaveBeenCalled();
  });

  it("is judged like any other session once its time passes: the outcome sweep and auto-completion read no payment dispute", () => {
    for (const file of [
      "lib/booking/session-outcome-sweep.ts",
      "scripts/appointments/auto-complete-appointments.ts",
    ]) {
      expect(
        readFileSync(join(__dirname, "..", "..", file), "utf8"),
      ).not.toMatch(
        /\.dispute\.|dispute-guard|DISPUTE_INACTIVE_FOR_GATING|disputes:/,
      );
    }
  });
});

it("a proposal the freeze closed is not counted against either side's reschedule cap", async () => {
  const findMany = vi.fn(async (_args: unknown) => []);
  await countedReleases({ rescheduleRequest: { findMany } } as never, {
    appointmentId: "apt-1",
    initiatorRole: "EXPERT",
  });
  expect(findMany.mock.calls[0][0]).toMatchObject({
    where: {
      appointmentId: "apt-1",
      AND: [
        {
          OR: [
            { resolutionNote: null },
            { resolutionNote: { not: DISPUTE_FREEZE_REASON } },
          ],
        },
      ],
    },
  });
});

it("a class or webinar cancelled under a seat's dispute tells that learner the refund waits for the bank", () => {
  const read = (file: string) =>
    readFileSync(join(__dirname, "..", "..", file), "utf8");
  expect(read("lib/payments/operations/event-refunds.ts")).toMatch(
    /has an open dispute[^\n]*\n\s+waitsForDispute: true,/,
  );
  const route = read("app/api/appointments/[appointmentId]/cancel/route.ts");
  expect(route).toMatch(
    /userIds: Array\.from\(disputed\),\s+refundText: REFUND_WAITS_FOR_DISPUTE_TEXT,/,
  );
  expect(route).toMatch(/filter\(\(f\) => f\.waitsForDispute\)/);
});
