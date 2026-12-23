/**
 * @vitest-environment node
 */

/**
 * #1780 row 4 (E-4, E-3b) — the day-14 sweep refunds each seat that held a
 * cancelled, never-made-up session one unit under `occ:<occ>:pay:<pay>`: a
 * seat that already skipped the make-up carries the key and is not refunded
 * again; a made-up session is only stamped.
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
const refundBookingPayment = vi.hoisted(() =>
  vi.fn(async function () {
    return {
      refundId: "rf",
      amountRefundedPaise: 10_000,
      rail: "GATEWAY",
    };
  }),
);
vi.mock("../../lib/payments/operations/booking-refund", () => ({
  refundBookingPayment: (...a: unknown[]) => refundBookingPayment(...(a as [])),
}));
const mockLease = vi.hoisted(() => ({ controller: new AbortController() }));
vi.mock("../../lib/cron/with-cron-lock", () => ({
  withCronLock: (
    _job: string,
    _opts: unknown,
    fn: (lease: { signal: AbortSignal }) => unknown,
  ) => fn({ signal: mockLease.controller.signal }),
  readJobCheckpoint: async () => null,
}));
vi.mock("../../lib/novu/outbox", () => ({ stageTrigger: vi.fn() }));
const mockStageCancelledEmail = vi.hoisted(() =>
  vi.fn(async (..._a: unknown[]) => []),
);
vi.mock("../../lib/email/senders/booking", () => ({
  stageAppointmentCancelledEmail: (...a: unknown[]) =>
    mockStageCancelledEmail(...a),
}));
vi.mock("../../utils/appointmentlock", () => ({
  withAppointmentLock: (_id: string, fn: () => unknown) => fn(),
}));
vi.mock("../../lib/booking/class-series", () => ({
  SEAT_SHARE_REFUND_KEY_PREFIX: undefined,
  DISPUTE_LOST_KEY_PREFIX: undefined,
  CLASS_END_REFUND_KEY_PREFIX: undefined,
  ADMIN_EVENT_REFUND_KEY_PREFIX: undefined,
  seatLedger: async () => ({ unitPaise: BigInt(10_000) }),
}));

const CLASS_SESSION = vi.hoisted(() => ({
  id: "occ-5",
  appointmentId: "apt-1",
  ordinal: 5,
  startsAt: new Date("2026-09-01T10:00:00Z"),
  completionStatus: "CANCELLED",
  appointment: { class: { classPlan: { title: "Python" } } },
}));
const state = vi.hoisted(() => ({
  madeUp: null as { id: string } | null,
  due: [CLASS_SESSION] as unknown[],
  seatStatus: undefined as string | undefined,
  spent: new Set<string>(),
  seatPaymentId: null as string | null,
  events: [] as { correlationId: string; context: unknown }[],
  /** Who cancelled the session, as its history row records it. */
  cancelActor: null as string | null,
}));
const stamp = vi.hoisted(() =>
  vi.fn(async function () {
    return { count: 1 };
  }),
);
/** The where of every occurrence read, in order; the first is the 14-day cohort. */
const occurrenceReads: unknown[] = vi.hoisted(() => []);
vi.mock("../../lib/prisma", () => {
  const client: Record<string, unknown> = {
    appointmentOccurrence: {
      findMany: async (args: { where?: unknown } = {}) => {
        occurrenceReads.push(args.where);
        return state.due;
      },
      // The console reads its one occurrence by id; the make-up probe reads by ordinal.
      findFirst: async (args: { where?: { id?: string } } = {}) =>
        args.where?.id ? state.due[0] : state.madeUp,
      // Subscription voids of ended plans are a separate, money-free stamp.
      updateMany: async (args: { where: { appointment?: unknown } }) =>
        args.where.appointment ? { count: 0 } : stamp(),
    },
    payment: {
      // The stamp's re-read asks only for payments captured since the seats were read.
      findMany: async (args: { where?: { id?: { notIn?: string[] } } } = {}) =>
        ["pay-a", "pay-b"]
          .filter((id) => !args.where?.id?.notIn?.includes(id))
          .map((id) => ({
            id,
            amountPaise: 80_000,
            paymentIntent: `order_${id}`,
            currency: "INR",
            userId: `u-${id}`,
            createdAt: new Date("2026-08-01T00:00:00Z"),
          })),
      // Nothing refunded yet: the whole seat is still refundable.
      findUnique: async () => ({ refunds: [], disputes: [] }),
    },
    appointmentParticipant: {
      // Each buyer's one seat row, linked to `seatPaymentId` when a case sets it.
      findMany: async ({ where }: { where: { userId: { in: string[] } } }) =>
        where.userId.in.map((userId) => ({
          id: "seat-1",
          userId,
          paymentId: state.seatPaymentId,
          status: state.seatStatus,
          createdAt: new Date("2026-08-01T00:00:00Z"),
          holdStartedAt: null,
          // The class seat was sold every session, session 5 among them.
          sessionsSold: [1, 2, 3, 4, 5, 6, 7, 8],
        })),
    },
    bookingStatusHistory: {
      findFirst: async () =>
        state.cancelActor ? { actorUserId: state.cancelActor } : null,
    },
    // No plan has ended in these scenarios; plan-end settlement has its own suite.
    mentorship: { findMany: async () => [] },
    // No dispute on these payments waits for its figure.
    dispute: { findFirst: async () => null },
    systemEvent: {
      findFirst: async ({ where }: { where: { correlationId: string } }) =>
        state.events.find((e) => e.correlationId === where.correlationId) ??
        null,
      create: async ({
        data,
      }: {
        data: { correlationId: string; context: unknown };
      }) => state.events.push(data),
    },
    refund: {
      // pay-a skipped the make-up already: its key is spent.
      findUnique: async ({ where }: { where: { dedupeKey: string } }) =>
        state.spent.has(where.dedupeKey) ? { status: "SUCCEEDED" } : null,
    },
  };
  // The stamp runs in its own transaction on the same rows.
  client.$transaction = async (fn: (tx: unknown) => unknown) => fn(client);
  return { __esModule: true, default: client };
});

import {
  settleCancelledSessionForOne,
  settleCancelledSessions,
} from "@/scripts/appointments/settle-cancelled-sessions";
import { matchesWhere, type Where } from "../fixtures/mem-db.vt";

beforeEach(() => {
  vi.clearAllMocks();
  occurrenceReads.length = 0;
  state.madeUp = null;
  state.due = [CLASS_SESSION];
  state.seatStatus = undefined;
  state.seatPaymentId = null;
  state.spent = new Set(["occ:occ-5:pay:pay-a"]);
  state.events = [];
  state.cancelActor = null;
  mockLease.controller = new AbortController();
});

it("#1834 — a paid seat still HELD goes to the ops queue once, never refunded", async () => {
  state.seatStatus = "HELD";
  // The seat is funded by pay-b; pay-a is an older order and is not this seat's.
  state.seatPaymentId = "pay-b";
  await settleCancelledSessions();
  await settleCancelledSessions();
  expect(refundBookingPayment).not.toHaveBeenCalled();
  expect(state.events.map((e) => e.correlationId)).toEqual([
    "held-paid-seat:occ-5:pay-b",
  ]);
  expect(state.events[0].context).toMatchObject({
    occurrenceId: "occ-5",
    paymentId: "pay-b",
    participantId: "seat-1",
    unitPaise: 10_000,
  });
});

it("refunds only the seat whose key is not spent, then stamps the session", async () => {
  const result = await settleCancelledSessions();
  expect(refundBookingPayment).toHaveBeenCalledTimes(1);
  expect(refundBookingPayment).toHaveBeenCalledWith(
    expect.objectContaining({
      paymentId: "pay-b",
      amountPaise: 10_000,
      dedupeKey: "occ:occ-5:pay:pay-b",
      keepSeat: true,
    }),
  );
  expect(result.stamped).toBe(1);
});

it.each([
  ["the scheduled run", () => settleCancelledSessions()],
  [
    "the console's one-occurrence run",
    () => settleCancelledSessionForOne("occ-5"),
  ],
])(
  "%s starts no further seat refund once its lease is lost, and leaves the session unstamped",
  async (_door, settle) => {
    state.spent = new Set();
    refundBookingPayment.mockImplementationOnce(async () => {
      mockLease.controller.abort();
      return { refundId: "rf", amountRefundedPaise: 10_000, rail: "GATEWAY" };
    });
    const result = await settle();
    expect(refundBookingPayment).toHaveBeenCalledTimes(1);
    expect(stamp).not.toHaveBeenCalled();
    expect(result.stamped).toBe(0);
  },
);

it("a made-up session is stamped with zero refunds", async () => {
  state.madeUp = { id: "occ-make-up" };
  const result = await settleCancelledSessions();
  expect(refundBookingPayment).not.toHaveBeenCalled();
  expect(result.stamped).toBe(1);
});

it("#1569 — a voided class session: the skipped seat is not paid twice", async () => {
  state.due = [{ ...CLASS_SESSION, completionStatus: "VOIDED" }];
  await settleCancelledSessions();
  expect(refundBookingPayment).toHaveBeenCalledTimes(1);
  expect(refundBookingPayment).toHaveBeenCalledWith(
    expect.objectContaining({
      dedupeKey: "occ:occ-5:pay:pay-b",
      reason: "SESSION_VOIDED_NOT_MADE_UP",
    }),
  );
});

describe("the delayed refund notice of a host-cancelled session", () => {
  const stagedPayload = async () => {
    const { stageTrigger } =
      (await import("../../lib/novu/outbox")) as unknown as {
        stageTrigger: Mock;
      };
    return stageTrigger.mock.calls[0][0].payload as Record<string, unknown>;
  };

  it("is required for a seat holder someone else cancelled it for", async () => {
    state.cancelActor = "u-host";
    await settleCancelledSessions();
    expect(stagedPayload().requiredNotice).toBe("CLASS_SESSION_REFUNDED");
  });

  it("stays switchable for the seat holder who cancelled it themself", async () => {
    state.cancelActor = "u-pay-b";
    await settleCancelledSessions();
    expect(stagedPayload().requiredNotice).toBeUndefined();
  });
});

it.each([
  [
    "INTERNAL",
    "ORGANISATION",
    "The amount has been returned to the sponsoring organisation's balance.",
  ],
  ["CREDITS", "CREDITS", "Your credits have been restored."],
  ["GATEWAY", "BANK", "A refund of ₹100.00 is on its way"],
])(
  "a seat refunded on the %s rail is told where the money went",
  async (rail, returnedTo, refundText) => {
    refundBookingPayment.mockResolvedValueOnce({
      refundId: "rf",
      amountRefundedPaise: 10_000,
      rail,
    });
    await settleCancelledSessions();
    const { stageTrigger } =
      (await import("../../lib/novu/outbox")) as unknown as {
        stageTrigger: Mock;
      };
    expect(stageTrigger.mock.calls[0][0].payload).toMatchObject({ returnedTo });
    expect(mockStageCancelledEmail.mock.calls[0][1]).toMatchObject({
      refundText,
    });
  },
);

it("leaves an unconfirmed negative void out of the 14-day cohort, counts a confirmed one's 14 days from its confirmation and an outage void's from the void", async () => {
  await settleCancelledSessions();
  const cohort = occurrenceReads[0] as Where;
  const voided = (over: Record<string, unknown>) => ({
    seatsSettledAt: null,
    deletedAt: null,
    completionStatus: "VOIDED",
    voidedAt: new Date(Date.now() - 15 * 86_400_000),
    outcomeConfirmedAt: null,
    appointment: { classId: "cls-1", webinarId: null, consultationId: null },
    ...over,
  });
  // Weak, disputed or not yet judged: the window-close pass never stamped it.
  expect(matchesWhere(voided({ outcome: "HOST_ABSENT" }), cohort)).toBe(false);
  expect(matchesWhere(voided({ outcome: "CUT_SHORT" }), cohort)).toBe(false);
  // Confirmed 14 days ago or more, by the pass or by ops writing it: the make-up window ran from that confirmation.
  const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000);
  expect(
    matchesWhere(
      voided({ outcome: "CUT_SHORT", outcomeConfirmedAt: daysAgo(15) }),
      cohort,
    ),
  ).toBe(true);
  // Voided 20 days ago and confirmed yesterday: 13 days of the make-up window are left.
  expect(
    matchesWhere(
      voided({
        outcome: "CUT_SHORT",
        voidedAt: daysAgo(20),
        outcomeConfirmedAt: daysAgo(1),
      }),
      cohort,
    ),
  ).toBe(false);
  // An outage attributes nothing to anyone and needs no confirmation: 14 days from the void.
  expect(matchesWhere(voided({ outcome: "PLATFORM_OUTAGE" }), cohort)).toBe(
    true,
  );
  expect(
    matchesWhere(
      voided({ outcome: "PLATFORM_OUTAGE", voidedAt: daysAgo(13) }),
      cohort,
    ),
  ).toBe(false);
  expect(matchesWhere(voided({ outcome: null }), cohort)).toBe(true);
});
