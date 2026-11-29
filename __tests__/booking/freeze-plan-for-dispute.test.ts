/**
 * @jest-environment node
 */

/**
 * The freeze a payment dispute puts on a plan: an open reschedule proposal is
 * closed at nobody's cost, the sessions placed ahead and the ones the proposal
 * had released go back to the plan in one write, both sides are told, and
 * nothing is spent from a strike record, a return allowance or a reschedule cap.
 */
const transitionOccurrenceCompletion = jest.fn(async (..._a: unknown[]) => 3);
const transitionRescheduleRequest = jest.fn(
  async (..._a: unknown[]) => undefined,
);
const settleParentAfterReschedule = jest.fn(
  async (..._a: unknown[]) => undefined,
);
const stageNoticesForFreedWindows = jest.fn(async (..._a: unknown[]) => ({
  bells: [],
  emails: [],
}));
const stageBell = jest.fn(
  async (_tx: unknown, args: { recipients: string[] }) => ({
    id: `bell-${args.recipients[0]}`,
  }),
);
const stageAppointmentCancelledEmail = jest.fn(async (..._a: unknown[]) => []);

jest.mock("@/lib/prisma", () => ({ __esModule: true, default: {} }));
jest.mock("@/lib/booking/transitions", () => ({
  LIVE_SUBSCRIPTION_STATUSES: ["APPROVED"],
  transitionOccurrenceCompletion: (...a: unknown[]) =>
    transitionOccurrenceCompletion(...a),
  transitionRescheduleRequest: (...a: unknown[]) =>
    transitionRescheduleRequest(...a),
}));
jest.mock("@/lib/booking/reschedule-restore", () => ({
  settleParentAfterReschedule: (...a: unknown[]) =>
    settleParentAfterReschedule(...a),
}));
jest.mock("@/lib/booking/backup-interest", () => ({
  stageNoticesForFreedWindows: (...a: unknown[]) =>
    stageNoticesForFreedWindows(...a),
  flushBackupInterestNotices: jest.fn(),
}));
jest.mock("@/lib/booking/participants", () => ({
  releaseParticipant: jest.fn(),
}));
jest.mock("@/lib/booking/event-waitlist", () => ({
  stageSeatOpenedNotices: jest.fn(),
}));
jest.mock("@/lib/stream/access-revocation", () => ({
  persistSeatRevocationInTx: jest.fn(),
}));
jest.mock("@/lib/novu/stage-bell", () => ({
  stageBell: (tx: unknown, args: { recipients: string[] }) =>
    stageBell(tx, args),
}));
jest.mock("@/lib/novu/stage-then-attempt", () => ({
  flushNotificationsAfter: jest.fn(),
}));
jest.mock("@/lib/novu/humanize", () => ({
  DEFAULT_NOTIFICATION_TIMEZONE: "Asia/Kolkata",
  formatNotificationDateTime: (at: Date) => at.toISOString(),
  resolveRecipientTimezones: async () => new Map(),
}));
jest.mock("@/lib/novu/resolve-href", () => ({
  notificationHref: () => "/appointments",
}));
jest.mock("@/lib/email/senders/booking", () => ({
  stageAppointmentCancelledEmail: (...a: unknown[]) =>
    stageAppointmentCancelledEmail(...a),
}));

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Tx } from "@/lib/prisma";
import { freezePlanForDispute } from "@/lib/booking/dispute-freeze";
import {
  DISPUTE_FREEZE_REASON,
  countedReleases,
} from "@/lib/booking/released-sessions";

const NOW = new Date("2027-03-20T00:00:00.000Z");
const at = (day: number) => new Date(Date.UTC(2027, 2, day, 10));

const planWrapper = {
  id: "apt-1",
  organizationId: null,
  subscription: {
    id: "sub-1",
    requestedBy: { user: { id: "u-learner", name: "Learner" } },
    subscriptionPlan: {
      title: "Twelve weeks",
      consultantProfile: { user: { id: "u-expert", name: "Expert" } },
    },
  },
};
const proposal = {
  id: "rr-1",
  appointmentId: "apt-1",
  createdAt: at(1),
  originStatus: "APPROVED",
  releasedOccurrenceIds: ["occ-released"],
  appointment: { consultationId: null, subscriptionId: "sub-1" },
};
const session = (id: string, day: number) => ({
  id,
  startsAt: at(day),
  endsAt: new Date(at(day).getTime() + 3_600_000),
  consultantProfileId: "cp-1",
});

function frozenTx(world: {
  wrapper: unknown;
  proposal?: unknown;
  sessions?: unknown[];
}) {
  const subscriptionUpdate = jest.fn();
  const tx = {
    payment: {
      findUnique: jest.fn(async () => ({ appointment: world.wrapper })),
    },
    rescheduleRequest: {
      findFirst: jest.fn(async () => world.proposal ?? null),
    },
    appointmentOccurrence: {
      findMany: jest.fn(async () => world.sessions ?? []),
    },
    subscription: { updateMany: subscriptionUpdate },
  } as unknown as Tx;
  return { tx, subscriptionUpdate };
}
const freeze = (tx: Tx) =>
  freezePlanForDispute(tx, {
    paymentId: "pay-1",
    disputeRowId: "dispute-row-1",
    now: NOW,
  });

beforeEach(() => jest.clearAllMocks());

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
      wrapper: { ...planWrapper, subscription: null },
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
  const findMany = jest.fn(async (_args: unknown) => []);
  await countedReleases({ rescheduleRequest: { findMany } } as never, {
    appointmentId: "apt-1",
    initiatorRole: "CONSULTANT",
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
