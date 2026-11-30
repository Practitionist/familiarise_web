/**
 * @jest-environment node
 */

/**
 * A plan under a payment dispute: the verdict moves its end out by the time
 * frozen or ends it now, and every door that places a session asks the guard.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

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
jest.mock("@/lib/payments/operations/refund-owed", () => ({
  stampRefundOwed: (...a: unknown[]) => stampRefundOwed(...a),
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

function planTx(sub: Record<string, unknown> | null) {
  const updateMany = jest.fn(async (_args: unknown) => ({ count: 1 }));
  const tx = {
    payment: {
      findUnique: jest.fn(async () => ({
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
  } as unknown as Tx;
  return { tx, updateMany };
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
    openedAt: new Date(NOW.getTime() - 20 * DAY_MS),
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

  it("won: the end moves out by the time the dispute was open, on the end it read", async () => {
    const { tx, updateMany } = planTx(livePlan());
    await verdict(tx, "won");
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: "sub-1", status: "APPROVED", planEndsAt: ENDS },
      data: { planEndsAt: new Date(ENDS.getTime() + 20 * DAY_MS) },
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
  function seatTx(seat: { id: string; status: string } | null) {
    return {
      payment: {
        findUnique: jest.fn(async () => ({
          id: "pay-1",
          userId: "u-seat",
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

it.each([
  [
    "lib/booking/allocation/guards.ts",
    /bookingIsFrozen\(tx, \{\s*appointment: \{ \[`\$\{eventType\}Id`\]: eventId \},\s*\}\)/,
  ],
  [
    "lib/booking/incident-rebook.ts",
    /bookingIsFrozen\(tx, \{\s*appointmentId: voided\.appointmentId,?\s*\}\)/,
  ],
  [
    "lib/booking/reschedule-restore.ts",
    /bookingIsFrozen\(tx, \{ appointmentId: request\.appointmentId \}\)/,
  ],
  [
    "scripts/appointments/settle-cancelled-sessions.ts",
    /bookingIsFrozen\(tx, \{ appointmentId \}\)/,
  ],
])("%s asks the guard inside its transaction", (file, call) => {
  expect(readFileSync(join(__dirname, "..", "..", file), "utf8")).toMatch(call);
});
