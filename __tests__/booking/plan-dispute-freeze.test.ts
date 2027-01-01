/**
 * @vitest-environment node
 */

/**
 * A plan under a payment dispute: the verdict moves its end out by the time
 * frozen or ends it now, and every door that places a session asks the guard.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/lib/prisma", () => ({ __esModule: true, default: {} }));
const transitionOccurrenceCompletion = vi.hoisted(() =>
  vi.fn(async (..._a: unknown[]) => 1),
);
const transitionRescheduleRequest = vi.hoisted(() =>
  vi.fn(async (..._a: unknown[]) => undefined),
);
const endExtras = vi.hoisted(() =>
  vi.fn(async (..._a: unknown[]) => undefined),
);
vi.mock("@/lib/booking/extra-session-end", () => ({
  endExtrasOfPaidBackPlan: (...a: unknown[]) => endExtras(...a),
}));
vi.mock("@/lib/booking/transitions", async () => ({
  ...(await vi.importActual<typeof import("@/lib/booking/transitions")>(
    "@/lib/booking/transitions",
  )),
  transitionOccurrenceCompletion: (...a: unknown[]) =>
    transitionOccurrenceCompletion(...a),
  transitionRescheduleRequest: (...a: unknown[]) =>
    transitionRescheduleRequest(...a),
}));
const settleParentAfterReschedule = vi.hoisted(() =>
  vi.fn(async (..._a: unknown[]) => undefined),
);
vi.mock("@/lib/booking/reschedule-restore", () => ({
  settleParentAfterReschedule: (...a: unknown[]) =>
    settleParentAfterReschedule(...a),
}));
const stageNoticesForFreedWindows = vi.hoisted(() =>
  vi.fn(async function (..._a: unknown[]) {
    return {
      bells: [],
      emails: [],
    };
  }),
);
vi.mock("@/lib/booking/backup-interest", () => ({
  stageNoticesForFreedWindows: (...a: unknown[]) =>
    stageNoticesForFreedWindows(...a),
  flushBackupInterestNotices: vi.fn(),
}));
const stageBell = vi.hoisted(() => vi.fn(async (..._a: unknown[]) => null));
const releaseParticipant = vi.hoisted(() =>
  vi.fn(async (..._a: unknown[]) => 1),
);
const persistSeatRevocationInTx = vi.hoisted(() =>
  vi.fn(async (..._a: unknown[]) => null),
);
const stageSeatOpenedNotices = vi.hoisted(() =>
  vi.fn(async (..._a: unknown[]) => null),
);
vi.mock("@/lib/novu/stage-bell", () => ({
  stageBell: (...a: unknown[]) => stageBell(...a),
}));
vi.mock("@/lib/booking/participants", () => ({
  PAID_PARTICIPANT_STATUSES: undefined,
  releaseParticipant: (...a: unknown[]) => releaseParticipant(...a),
}));
vi.mock("@/lib/booking/event-waitlist", () => ({
  stageSeatOpenedNotices: (...a: unknown[]) => stageSeatOpenedNotices(...a),
}));
const releasedSeatOwedTx = vi.hoisted(() =>
  vi.fn(
    async (..._a: unknown[]): Promise<{ amountPaise: number | null } | null> =>
      null,
  ),
);
const stampOwedOrHeld = vi.hoisted(() =>
  vi.fn(async (..._a: unknown[]) => null),
);
vi.mock("@/lib/payments/operations/event-refunds", () => ({
  releasedSeatOwedTx: (...a: unknown[]) => releasedSeatOwedTx(...a),
}));
const netOwedOfDisputeReturn = vi.hoisted(() =>
  vi.fn(
    async (_tx: unknown, _paymentId: string, returnedPaise: number) =>
      returnedPaise,
  ),
);
vi.mock("@/lib/payments/operations/refund-owed", () => ({
  stampOwedOrHeld: (...a: unknown[]) => stampOwedOrHeld(...a),
  netOwedOfDisputeReturn: (tx: unknown, paymentId: string, paise: number) =>
    netOwedOfDisputeReturn(tx, paymentId, paise),
}));
const netHeldTopUpsOfDisputeReturnTx = vi.hoisted(() =>
  vi.fn(async (..._a: unknown[]) => undefined),
);
vi.mock("@/lib/backoffice/top-up-hold", () => ({
  netHeldTopUpsOfDisputeReturnTx: (...a: unknown[]) =>
    netHeldTopUpsOfDisputeReturnTx(...a),
}));
vi.mock("@/lib/stream/access-revocation", () => ({
  persistSeatRevocationInTx: (...a: unknown[]) =>
    persistSeatRevocationInTx(...a),
}));
vi.mock("@/lib/novu/stage-then-attempt", () => ({
  flushNotificationsAfter: vi.fn(),
}));
vi.mock("@/lib/novu/humanize", () => ({
  planTitleOrSessionLabel: (title?: string | null) => title ?? "Session",
  DEFAULT_NOTIFICATION_TIMEZONE: "Asia/Kolkata",
  formatNotificationDateTime: (at: Date) => at.toISOString(),
  resolveRecipientTimezones: async () => new Map(),
}));
vi.mock("@/lib/novu/resolve-href", () => ({
  notificationHref: () => "/appointments",
  appointmentItemHref: (id: string) => `/appointments/${id}`,
}));
vi.mock("@/lib/email/senders/booking", () => ({}));

import type { Tx } from "@/lib/prisma";
import { applyDisputeVerdictToBooking } from "@/lib/booking/dispute-freeze";
import { bookingIsFrozen } from "@/lib/payments/dispute-guard";
import { DISPUTE_FREEZE_REASON } from "@/lib/booking/released-sessions";
import { freezeDateAt } from "../fixtures/frozen-date";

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
    /** An open reschedule proposal on the plan. */
    proposal?: Record<string, unknown>;
    /** The sessions placed ahead, and the ones the proposal had released. */
    sessions?: Record<string, unknown>[];
  } = { mark: { reason: "PAYMENT_DISPUTE_PAUSED", createdAt: PAUSED_AT } },
) {
  const updateMany = vi.fn(async function (_args: unknown) {
    return { count: 1 };
  });
  const writeMark = vi.fn(async function (_args: unknown) {
    return {};
  });
  const tx = {
    payment: {
      findUnique: vi.fn(async function () {
        return {
          id: "pay-1",
          userId: "u-learner",
          disputes: [],
          appointment: {
            id: "apt-1",
            organizationId: null,
            classId: null,
            webinarId: null,
            mentorship: sub,
          },
        };
      }),
    },
    // The plan has no renewal.
    mentorship: { updateMany, findFirst: vi.fn(async () => null) },
    bookingStatusHistory: {
      findFirst: vi.fn(async () => world.mark ?? null),
      create: writeMark,
    },
    dispute: {
      findFirst: vi.fn(async () =>
        world.stillDisputed ? { id: "dispute-2" } : null,
      ),
    },
    rescheduleRequest: {
      findFirst: vi.fn(async () => world.proposal ?? null),
    },
    appointmentOccurrence: {
      findMany: vi.fn(async () => world.sessions ?? []),
    },
  } as unknown as Tx;
  return { tx, updateMany, writeMark };
}
const openProposal = {
  id: "rr-1",
  appointmentId: "apt-1",
  createdAt: PAUSED_AT,
  originStatus: "APPROVED",
  releasedOccurrenceIds: ["occ-released"],
  appointment: { consultationId: null, mentorshipId: "sub-1" },
};
const placed = (id: string, daysAhead: number) => ({
  id,
  startsAt: new Date(NOW.getTime() + daysAhead * DAY_MS),
  endsAt: new Date(NOW.getTime() + daysAhead * DAY_MS + 3_600_000),
  expertProfileId: "cp-1",
});
const livePlan = (planEndsAt: Date = ENDS) => ({
  id: "sub-1",
  status: "APPROVED",
  planEndsAt,
  schedulingPeriodStartsAt: new Date("2027-01-01T00:00:00.000Z"),
  schedulingTimezone: "UTC",
  requestedBy: { user: { id: "u-learner" } },
  mentorshipPlan: {
    durationInMonths: 3,
    title: "Twelve weeks",
    expertProfile: { user: { id: "u-expert" } },
  },
});
const verdict = (tx: Tx, settledAs: "won" | "lost") =>
  applyDisputeVerdictToBooking(tx, {
    paymentId: "pay-1",
    disputeRowId: "dispute-row-1",
    settledAs,
    now: NOW,
  });

beforeEach(() => vi.clearAllMocks());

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

  it.each([
    ["APPROVED", "lost", 1],
    ["COMPLETED", "lost", 1],
    ["APPROVED", "won", 0],
  ] as const)(
    "on a plan that is %s, %s: %i cancel of the free extra sessions still ahead",
    async (status, settledAs, times) => {
      const { tx } = planTx({ ...livePlan(), status });
      await verdict(tx, settledAs);
      expect(endExtras).toHaveBeenCalledTimes(times);
      if (times > 0) {
        expect(endExtras).toHaveBeenCalledWith(
          tx,
          "apt-1",
          expect.objectContaining({ at: NOW }),
        );
      }
    },
  );

  it("won: the end moves out by the time the plan was actually paused, and the pause is closed", async () => {
    const { tx, updateMany, writeMark } = planTx(livePlan());
    await verdict(tx, "won");
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: "sub-1", status: "APPROVED", planEndsAt: ENDS },
      data: { planEndsAt: new Date(ENDS.getTime() + 20 * DAY_MS) },
    });
    expect(writeMark).toHaveBeenCalledWith({
      data: expect.objectContaining({
        entity: "MENTORSHIP",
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
      const { tx, updateMany, writeMark } = planTx(livePlan(), {
        ...world,
        proposal: openProposal,
        sessions: [placed("occ-a", 4)],
      });
      await verdict(tx, "won");
      expect(updateMany).not.toHaveBeenCalled();
      expect(writeMark).not.toHaveBeenCalled();
      expect(stageBell).not.toHaveBeenCalled();
      // The sessions placed ahead and the open proposal stand.
      expect(transitionOccurrenceCompletion).not.toHaveBeenCalled();
      expect(transitionRescheduleRequest).not.toHaveBeenCalled();
    },
  );

  it("lost on a plan that was never paused: the open proposal is closed at nobody's cost, every session ahead goes back to the plan, and no pause is recorded or announced", async () => {
    const { tx, updateMany, writeMark } = planTx(livePlan(), {
      mark: null,
      proposal: openProposal,
      sessions: [placed("occ-released", 2), placed("occ-a", 4)],
    });

    await verdict(tx, "lost");

    expect(transitionRescheduleRequest).toHaveBeenCalledTimes(1);
    expect(transitionRescheduleRequest.mock.calls[0][1]).toEqual({
      where: { id: "rr-1" },
      to: "EXPIRED",
      reason: DISPUTE_FREEZE_REASON,
      data: { resolutionNote: DISPUTE_FREEZE_REASON },
    });
    expect(settleParentAfterReschedule).toHaveBeenCalledTimes(1);
    expect(transitionOccurrenceCompletion).toHaveBeenCalledTimes(1);
    expect(transitionOccurrenceCompletion.mock.calls[0][1]).toMatchObject({
      where: { id: { in: ["occ-released", "occ-a"] }, appointmentId: "apt-1" },
      to: "CANCELLED",
      fromIn: ["SCHEDULED", "RESCHEDULED"],
      reason: DISPUTE_FREEZE_REASON,
      actorUserId: null,
    });
    // The host's waiters hear of the freed time; neither side hears of a pause.
    expect(stageNoticesForFreedWindows).toHaveBeenCalledTimes(1);
    expect(writeMark).not.toHaveBeenCalled();
    expect(stageBell).not.toHaveBeenCalled();
    expect(updateMany).toHaveBeenCalledWith({
      where: {
        id: "sub-1",
        status: { in: ["PENDING", "APPROVED"] },
        planEndsAt: ENDS,
      },
      data: { planEndsAt: NOW },
    });
  });

  it("lost on a paused plan: a session placed since the pause goes back too, and the only mark written closes the pause", async () => {
    const { tx, writeMark } = planTx(livePlan(), {
      mark: { reason: "PAYMENT_DISPUTE_PAUSED", createdAt: PAUSED_AT },
      sessions: [placed("occ-late", 3)],
    });

    await verdict(tx, "lost");

    expect(transitionOccurrenceCompletion.mock.calls[0][1]).toMatchObject({
      where: { id: { in: ["occ-late"] } },
      to: "CANCELLED",
    });
    expect(writeMark).toHaveBeenCalledTimes(1);
    expect(writeMark).toHaveBeenCalledWith({
      data: expect.objectContaining({ reason: "PAYMENT_DISPUTE_ENDED" }),
    });
  });

  it("lost on a plan that was never paused: the plan still ends now", async () => {
    const { tx, updateMany, writeMark } = planTx(livePlan(), { mark: null });
    await verdict(tx, "lost");
    expect(updateMany).toHaveBeenCalledWith({
      where: {
        id: "sub-1",
        status: { in: ["PENDING", "APPROVED"] },
        planEndsAt: ENDS,
      },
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
      where: {
        id: "sub-1",
        status: { in: ["PENDING", "APPROVED"] },
        planEndsAt: ENDS,
      },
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
        findUnique: vi.fn(async function () {
          return {
            id: "pay-1",
            userId: "u-seat",
            disputes,
            appointment: {
              id: "apt-class",
              organizationId: null,
              classId: "class-1",
              webinarId: null,
              mentorship: null,
            },
          };
        }),
      },
      appointmentParticipant: { findFirst: vi.fn(async () => seat) },
      // The class has no extra session ahead.
      appointment: { findMany: vi.fn(async () => []) },
      $queryRaw: vi.fn(async () => []),
    } as unknown as Tx;
  }

  it("lost: the seat ends in the verdict's transaction, its room access goes, and its place opens as of the release", async () => {
    // The verdict's own instant, NOW, is long past by the time the seat's row is free.
    const releasedAt = new Date(NOW.getTime() + 60_000);
    releaseParticipant.mockImplementationOnce(async () => {
      freezeDateAt(releasedAt.toISOString());
      return 1;
    });
    await verdict(seatTx({ id: "seat-1", status: "CONFIRMED" }), "lost");
    expect(releaseParticipant).toHaveBeenCalledWith(
      expect.anything(),
      { id: "seat-1", role: "LEARNER" },
      {
        fromIn: ["CONFIRMED"],
        history: {
          reason: "payment_dispute_lost",
          actorUserId: null,
          at: expect.any(Date),
        },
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
      releasedAt,
    );
    vi.useRealTimers();
  });

  const lostInPart = {
    id: "dispute-row-1",
    status: "LOST",
    amountPaise: 800_000,
    deductedAmountPaise: 300_000,
  };

  it("lost in part: what is undelivered and still held is stamped owed in the verdict's transaction, net of what the bank took", async () => {
    releasedSeatOwedTx.mockResolvedValueOnce({ amountPaise: 300_000 });
    const tx = seatTx({ id: "seat-1", status: "CONFIRMED" }, [lostInPart]);

    await verdict(tx, "lost");

    expect(releasedSeatOwedTx).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        appointmentId: "apt-class",
        userId: "u-seat",
        releasedAt: NOW,
        returnAbsorbedPaise: 0,
      }),
    );
    expect(stampOwedOrHeld).toHaveBeenCalledWith(tx, {
      paymentId: "pay-1",
      amountPaise: 300_000,
      key: "dispute-lost:dispute-row-1:pay:pay-1",
      reason: "PAYMENT_DISPUTE_LOST_UNDELIVERED_SESSIONS",
    });
  });

  it("lost in full: nothing is owed, so nothing is stamped", async () => {
    await verdict(seatTx({ id: "seat-1", status: "CONFIRMED" }), "lost");
    expect(stampOwedOrHeld).not.toHaveBeenCalled();
  });

  it("an owed refund already on the payment absorbs 200,000 of the 300,000 taken: the seat's share comes off by the other 100,000 only, and a held payment records the rest for a person", async () => {
    netOwedOfDisputeReturn.mockResolvedValueOnce(100_000);
    releasedSeatOwedTx.mockResolvedValueOnce({ amountPaise: 500_000 });
    const tx = seatTx({ id: "seat-1", status: "CONFIRMED" }, [lostInPart]);

    await verdict(tx, "lost");

    expect(releasedSeatOwedTx).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({ returnAbsorbedPaise: 200_000 }),
    );
    expect(stampOwedOrHeld).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({ amountPaise: 500_000 }),
    );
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

  it("lost after another door released the seat: what no owed marker absorbed comes off the refunds held behind it, under this dispute", async () => {
    netOwedOfDisputeReturn.mockResolvedValueOnce(200_000);
    const tx = seatTx(null, [lostInPart]);

    await verdict(tx, "lost");

    expect(netHeldTopUpsOfDisputeReturnTx.mock.calls).toEqual([
      [tx, "pay-1", { disputeRowId: "dispute-row-1", returnedPaise: 200_000 }],
    ]);
  });

  it("lost on a live seat: the bank's return comes off the seat's own share, so nothing held is netted", async () => {
    releasedSeatOwedTx.mockResolvedValueOnce({ amountPaise: 300_000 });

    await verdict(
      seatTx({ id: "seat-1", status: "CONFIRMED" }, [lostInPart]),
      "lost",
    );

    expect(netHeldTopUpsOfDisputeReturnTx).not.toHaveBeenCalled();
  });

  it("lost with no figure after the event was already cancelled: the cancel's owed refund is kept whole for the figure to net", async () => {
    const tx = seatTx(null, [
      {
        id: "dispute-row-1",
        status: "LOST",
        amountPaise: 300_000,
        deductedAmountPaise: null,
      },
    ]);

    await verdict(tx, "lost");

    expect(netOwedOfDisputeReturn).not.toHaveBeenCalled();
  });

  it("lost with no figure on a live seat: the undelivered share is stamped without the bank's return, for the figure to net", async () => {
    releasedSeatOwedTx.mockResolvedValueOnce({ amountPaise: 600_000 });
    const known = {
      id: "dispute-row-0",
      status: "LOST",
      amountPaise: 100_000,
      deductedAmountPaise: 100_000,
    };
    const tx = seatTx({ id: "seat-1", status: "CONFIRMED" }, [
      known,
      {
        id: "dispute-row-1",
        status: "CLOSED",
        amountPaise: 300_000,
        deductedAmountPaise: null,
      },
    ]);

    await verdict(tx, "lost");

    expect(releasedSeatOwedTx).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({ returnAbsorbedPaise: 0 }),
    );
    expect(stampOwedOrHeld).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({ amountPaise: 600_000 }),
    );
  });

  it("lost on a live seat that already owes a refund: the bank's return comes off it first, once, then the seat ends", async () => {
    const order: string[] = [];
    netOwedOfDisputeReturn.mockImplementationOnce(async () => {
      order.push("net");
      return 0;
    });
    releaseParticipant.mockImplementationOnce(async () => {
      order.push("release");
      return 1;
    });
    const tx = seatTx({ id: "seat-1", status: "CONFIRMED" }, [
      {
        id: "dispute-row-1",
        status: "LOST",
        amountPaise: 300_000,
        deductedAmountPaise: 300_000,
      },
    ]);

    await verdict(tx, "lost");

    expect(netOwedOfDisputeReturn.mock.calls).toEqual([[tx, "pay-1", 300_000]]);
    expect(order).toEqual(["net", "release"]);
  });

  it("won: nothing is written for the seat", async () => {
    await verdict(seatTx({ id: "seat-1", status: "CONFIRMED" }), "won");
    expect(releaseParticipant).not.toHaveBeenCalled();
    expect(stageBell).not.toHaveBeenCalled();
  });
});

it("the guard reads live disputes, and decided ones still waiting for their figure, on the payments it is given, on the client it is given", async () => {
  const findFirst = vi.fn(async function (_args: unknown) {
    return { id: "d-1" };
  });
  expect(
    await bookingIsFrozen({ dispute: { findFirst } } as never, {
      appointmentId: "apt-1",
    }),
  ).toBe(true);
  expect(findFirst).toHaveBeenCalledWith({
    where: {
      payment: { appointmentId: "apt-1" },
      OR: [
        {
          status: {
            notIn: [
              "WON",
              "LOST",
              "CHARGE_REFUNDED",
              "CLOSED",
              "WARNING_CLOSED",
            ],
          },
        },
        {
          status: { in: ["LOST", "CHARGE_REFUNDED", "CLOSED"] },
          deductedAmountPaise: null,
        },
      ],
    },
    select: { id: true },
  });
});
