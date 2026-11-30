/**
 * @jest-environment node
 */

/**
 * A plan under a payment dispute: the verdict moves its end out by the time
 * frozen or ends it now, and every door that places a session asks the guard.
 */

jest.mock("@/lib/prisma", () => ({ __esModule: true, default: {} }));
jest.mock("@/lib/booking/reschedule-restore", () => ({
  settleParentAfterReschedule: jest.fn(),
}));
jest.mock("@/lib/booking/backup-interest", () => ({
  stageNoticesForFreedWindows: jest.fn(),
  flushBackupInterestNotices: jest.fn(),
}));
const stageBell = jest.fn(async (..._a: unknown[]) => null);
const releaseParticipant = jest.fn(async (..._a: unknown[]) => 1);
const persistSeatRevocationInTx = jest.fn(async (..._a: unknown[]) => null);
const stageSeatOpenedNotices = jest.fn(async (..._a: unknown[]) => null);
jest.mock("@/lib/novu/stage-bell", () => ({
  stageBell: (...a: unknown[]) => stageBell(...a),
}));
jest.mock("@/lib/booking/participants", () => ({
  releaseParticipant: (...a: unknown[]) => releaseParticipant(...a),
}));
jest.mock("@/lib/booking/event-waitlist", () => ({
  stageSeatOpenedNotices: (...a: unknown[]) => stageSeatOpenedNotices(...a),
}));
const releasedSeatOwedTx = jest.fn(
  async (..._a: unknown[]): Promise<{ amountPaise: number | null } | null> =>
    null,
);
const stampRefundOwed = jest.fn(async (..._a: unknown[]) => true);
jest.mock("@/lib/payments/operations/event-refunds", () => ({
  releasedSeatOwedTx: (...a: unknown[]) => releasedSeatOwedTx(...a),
}));
const netOwedOfDisputeReturn = jest.fn(async (..._a: unknown[]) => undefined);
jest.mock("@/lib/payments/operations/refund-owed", () => ({
  stampRefundOwed: (...a: unknown[]) => stampRefundOwed(...a),
  netOwedOfDisputeReturn: (...a: unknown[]) => netOwedOfDisputeReturn(...a),
}));
jest.mock("@/lib/stream/access-revocation", () => ({
  persistSeatRevocationInTx: (...a: unknown[]) =>
    persistSeatRevocationInTx(...a),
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
jest.mock("@/lib/email/senders/booking", () => ({}));

import type { Tx } from "@/lib/prisma";
import { applyDisputeVerdictToBooking } from "@/lib/booking/dispute-freeze";
import { bookingIsFrozen } from "@/lib/payments/dispute-guard";

const DAY_MS = 86_400_000;
const NOW = new Date("2027-03-20T00:00:00.000Z");
const ENDS = new Date("2027-04-30T00:00:00.000Z");
const PAUSED_AT = new Date(NOW.getTime() - 20 * DAY_MS);

function planTx(
  sub: Record<string, unknown> | null,
  world: {
    /** The plan's latest freeze mark. */
    mark?: { reason: string; createdAt: Date } | null;
    /** Another dispute on the booking is still live. */
    stillDisputed?: boolean;
  } = { mark: { reason: "PAYMENT_DISPUTE_PAUSED", createdAt: PAUSED_AT } },
) {
  const updateMany = jest.fn(async (_args: unknown) => ({ count: 1 }));
  const writeMark = jest.fn(async (_args: unknown) => ({}));
  const tx = {
    payment: {
      findUnique: jest.fn(async () => ({
        id: "pay-1",
        userId: "u-learner",
        appointment: {
          id: "apt-1",
          organizationId: null,
          classId: null,
          webinarId: null,
          subscription: sub,
        },
      })),
    },
    subscription: { updateMany },
    bookingStatusHistory: {
      findFirst: jest.fn(async () => world.mark ?? null),
      create: writeMark,
    },
    dispute: {
      findFirst: jest.fn(async () =>
        world.stillDisputed ? { id: "dispute-2" } : null,
      ),
    },
  } as unknown as Tx;
  return { tx, updateMany, writeMark };
}
const livePlan = (planEndsAt: Date = ENDS) => ({
  id: "sub-1",
  status: "APPROVED",
  planEndsAt,
  schedulingPeriodStartsAt: new Date("2027-01-01T00:00:00.000Z"),
  schedulingTimezone: "UTC",
  requestedBy: { user: { id: "u-learner" } },
  subscriptionPlan: {
    durationInMonths: 3,
    title: "Twelve weeks",
    consultantProfile: { user: { id: "u-expert" } },
  },
});
const verdict = (tx: Tx, settledAs: "won" | "lost") =>
  applyDisputeVerdictToBooking(tx, {
    paymentId: "pay-1",
    disputeRowId: "dispute-row-1",
    settledAs,
    now: NOW,
  });

beforeEach(() => jest.clearAllMocks());

describe("the plan's half of a dispute verdict", () => {
  it("won: both sides are told the plan has resumed, with its new end date", async () => {
    const { tx } = planTx(livePlan());
    await verdict(tx, "won");
    const newEnd = new Date(ENDS.getTime() + 20 * DAY_MS).toISOString();
    expect(stageBell.mock.calls.map(([, args]) => args)).toMatchObject([
      {
        workflowId: "general-announcement",
        recipients: ["u-expert"],
        payload: { content: expect.stringContaining(newEnd) },
      },
      { recipients: ["u-learner"] },
    ]);
  });

  it("lost: nobody gets a resumed notice", async () => {
    const { tx } = planTx(livePlan());
    await verdict(tx, "lost");
    expect(stageBell).not.toHaveBeenCalled();
  });

  it("won: the end moves out by the time the plan was actually paused, and the pause is closed", async () => {
    const { tx, updateMany, writeMark } = planTx(livePlan());
    await verdict(tx, "won");
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: "sub-1", status: "APPROVED", planEndsAt: ENDS },
      data: { planEndsAt: new Date(ENDS.getTime() + 20 * DAY_MS) },
    });
    expect(writeMark).toHaveBeenCalledWith({
      data: expect.objectContaining({
        entity: "SUBSCRIPTION",
        entityId: "sub-1",
        reason: "PAYMENT_DISPUTE_RESUMED",
        createdAt: NOW,
      }),
    });
  });

  it.each([
    ["a plan that was never paused", { mark: null }],
    [
      "a plan whose pause was already closed",
      { mark: { reason: "PAYMENT_DISPUTE_RESUMED", createdAt: PAUSED_AT } },
    ],
    [
      "a plan another dispute still holds",
      {
        mark: { reason: "PAYMENT_DISPUTE_PAUSED", createdAt: PAUSED_AT },
        stillDisputed: true,
      },
    ],
  ])(
    "won on %s: no extension, no mark and no notice",
    async (_label, world) => {
      const { tx, updateMany, writeMark } = planTx(livePlan(), world);
      await verdict(tx, "won");
      expect(updateMany).not.toHaveBeenCalled();
      expect(writeMark).not.toHaveBeenCalled();
      expect(stageBell).not.toHaveBeenCalled();
    },
  );

  it("lost on a plan that was never paused: the plan still ends now", async () => {
    const { tx, updateMany, writeMark } = planTx(livePlan(), { mark: null });
    await verdict(tx, "lost");
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: "sub-1", status: "APPROVED", planEndsAt: ENDS },
      data: { planEndsAt: NOW },
    });
    expect(writeMark).not.toHaveBeenCalled();
  });

  it("lost on a paused plan: the pause is closed, so a later verdict extends nothing", async () => {
    const { tx, writeMark } = planTx(livePlan());
    await verdict(tx, "lost");
    expect(writeMark).toHaveBeenCalledWith({
      data: expect.objectContaining({ reason: "PAYMENT_DISPUTE_ENDED" }),
    });
  });

  it("lost: the plan ends now, for the plan-end pass to settle", async () => {
    const { tx, updateMany } = planTx(livePlan());
    await verdict(tx, "lost");
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: "sub-1", status: "APPROVED", planEndsAt: ENDS },
      data: { planEndsAt: NOW },
    });
  });

  it.each([
    ["a payment that bought no plan", null, "won"],
    [
      "a plan that is no longer live",
      { ...livePlan(), status: "CANCELLED" },
      "won",
    ],
    [
      "a lost plan already past its end",
      livePlan(new Date(NOW.getTime() - 1)),
      "lost",
    ],
  ] as const)("writes nothing for %s", async (_label, sub, settledAs) => {
    const { tx, updateMany } = planTx(sub);
    await verdict(tx, settledAs);
    expect(updateMany).not.toHaveBeenCalled();
  });
});

describe("a class or webinar seat's half of a dispute verdict", () => {
  function seatTx(
    seat: { id: string; status: string } | null,
    disputes: Record<string, unknown>[] = [],
  ) {
    return {
      payment: {
        findUnique: jest.fn(async () => ({
          id: "pay-1",
          userId: "u-seat",
          disputes,
          appointment: {
            id: "apt-class",
            organizationId: null,
            classId: "class-1",
            webinarId: null,
            subscription: null,
          },
        })),
      },
      appointmentParticipant: { findFirst: jest.fn(async () => seat) },
    } as unknown as Tx;
  }

  it("lost: the seat ends in the verdict's transaction, its room access goes, and its place opens", async () => {
    await verdict(seatTx({ id: "seat-1", status: "CONFIRMED" }), "lost");
    expect(releaseParticipant).toHaveBeenCalledWith(
      expect.anything(),
      { id: "seat-1", role: "CONSULTEE" },
      {
        fromIn: ["CONFIRMED"],
        history: { reason: "payment_dispute_lost", actorUserId: null },
      },
    );
    expect(persistSeatRevocationInTx).toHaveBeenCalledWith(
      expect.anything(),
      "apt-class",
      ["u-seat"],
    );
    expect(stageSeatOpenedNotices).toHaveBeenCalledWith(
      expect.anything(),
      "apt-class",
      NOW,
    );
  });

  it("lost in part: what is undelivered and still held is stamped owed in the verdict's transaction, net of what the bank took", async () => {
    releasedSeatOwedTx.mockResolvedValueOnce({ amountPaise: 300_000 });
    const tx = seatTx({ id: "seat-1", status: "CONFIRMED" });

    await verdict(tx, "lost");

    expect(releasedSeatOwedTx).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        appointmentId: "apt-class",
        userId: "u-seat",
        releasedAt: NOW,
        lessDisputeReturn: true,
      }),
    );
    expect(stampRefundOwed).toHaveBeenCalledWith(tx, {
      paymentId: "pay-1",
      amountPaise: 300_000,
      key: "dispute-lost:dispute-row-1:pay:pay-1",
      reason: "PAYMENT_DISPUTE_LOST_UNDELIVERED_SESSIONS",
    });
  });

  it("lost in full: nothing is owed, so nothing is stamped", async () => {
    await verdict(seatTx({ id: "seat-1", status: "CONFIRMED" }), "lost");
    expect(stampRefundOwed).not.toHaveBeenCalled();
  });

  it("lost after the event was already cancelled: the refund the cancel left owed comes off by what the bank returned", async () => {
    const tx = seatTx(null, [
      {
        id: "dispute-row-1",
        status: "LOST",
        amountPaise: 300_000,
        deductedAmountPaise: 300_000,
      },
    ]);

    await verdict(tx, "lost");

    expect(releaseParticipant).not.toHaveBeenCalled();
    expect(netOwedOfDisputeReturn).toHaveBeenCalledWith(tx, "pay-1", 300_000);
  });

  it("lost on a live seat: the seat's own refund is stamped and no other marker is touched", async () => {
    await verdict(seatTx({ id: "seat-1", status: "CONFIRMED" }), "lost");
    expect(netOwedOfDisputeReturn).not.toHaveBeenCalled();
  });

  it("won: nothing is written for the seat", async () => {
    await verdict(seatTx({ id: "seat-1", status: "CONFIRMED" }), "won");
    expect(releaseParticipant).not.toHaveBeenCalled();
    expect(stageBell).not.toHaveBeenCalled();
  });
});

it("the guard reads live disputes on the payments it is given, on the client it is given", async () => {
  const findFirst = jest.fn(async (_args: unknown) => ({ id: "d-1" }));
  expect(
    await bookingIsFrozen({ dispute: { findFirst } } as never, {
      appointmentId: "apt-1",
    }),
  ).toBe(true);
  expect(findFirst).toHaveBeenCalledWith({
    where: {
      payment: { appointmentId: "apt-1" },
      status: {
        notIn: ["WON", "LOST", "CHARGE_REFUNDED", "CLOSED", "WARNING_CLOSED"],
      },
    },
    select: { id: true },
  });
});
