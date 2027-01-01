/**
 * @vitest-environment node
 */

/**
 * A same-key replay of a SUCCEEDED checkout answers what became of the money
 * and the booking, read from the payment's own rows: booked, refunded, being
 * refunded, or needs support. Only "booked" is a success. A replay of an open
 * checkout hands back the gateway deadline a fresh attempt would, and refuses
 * one whose deadline has passed.
 */

import { expect, it, vi } from "vitest";
const mockPaymentFindFirst = vi.hoisted(() => vi.fn());
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    payment: { findFirst: (...a: unknown[]) => mockPaymentFindFirst(...a) },
  },
}));

import { replayByIdempotencyKey } from "../../lib/payments/operations/checkout-replay";
import { SEAT_CHECKOUT_HOLD_MS } from "../../lib/payments/constants";
import { getErrorToast } from "../../lib/errors/mapping/payment-error-toast-map";

/** The row the replay's `select` returns for a paid checkout with a live booking. */
function succeeded(over: Record<string, unknown> = {}) {
  return {
    id: "pay-1",
    requestFingerprint: "fp",
    paymentIntent: "order_x",
    paymentStatus: "SUCCEEDED",
    paymentGateway: "RAZORPAY",
    amountPaise: 50_000,
    currency: "INR",
    appointmentId: "appt-1",
    isMockPayment: false,
    expiresAt: null,
    description: null,
    refundOwedKey: null,
    refunds: [],
    appointment: {
      deletedAt: null,
      appointmentType: "WEBINAR",
      participants: [{ id: "seat-1" }],
    },
    ...over,
  };
}

/** The row the replay's `select` returns for an open gateway checkout. */
function pending(
  appointmentType: "WEBINAR" | "CLASS" | "CONSULTATION",
  expiresInMs: number,
) {
  return {
    ...succeeded({
      paymentStatus: "PENDING",
      appointment: {
        deletedAt: null,
        appointmentType,
        participants: [{ id: "seat-1" }],
      },
    }),
    expiresAt: new Date(Date.now() + expiresInMs),
  };
}

async function replay(row: Record<string, unknown>) {
  mockPaymentFindFirst.mockResolvedValue(row);
  const res = await replayByIdempotencyKey("user-1", "ck_abc12345", "fp");
  if (!(res instanceof Response)) throw new Error("expected a response");
  return { status: res.status, body: await res.json() };
}

const noBooking = { appointmentId: null, appointment: null };
const endedBooking = {
  appointment: {
    deletedAt: null,
    appointmentType: "WEBINAR",
    participants: [],
  },
};

it("a paid checkout with a live booking is booked, and still skips payment", async () => {
  const { status, body } = await replay(succeeded());

  expect(status).toBe(200);
  expect(body).toMatchObject({
    success: true,
    skipPayment: true,
    outcome: "booked",
    appointmentId: "appt-1",
  });
  // The buyer's own seat decides "live": the read is scoped to the caller.
  expect(mockPaymentFindFirst).toHaveBeenCalledWith(
    expect.objectContaining({
      select: expect.objectContaining({
        appointment: {
          select: {
            deletedAt: true,
            appointmentType: true,
            mentorship: { select: { id: true } },
            participants: expect.objectContaining({
              where: expect.objectContaining({ userId: "user-1" }),
            }),
          },
        },
      }),
    }),
  );
});

it.each([
  [
    "a capture that funded no booking and is queued for its automatic refund",
    {
      ...noBooking,
      description:
        "Auto-refund pending: capture landed after the seat was released. Booking NOT confirmed.",
    },
    "being_refunded",
    "CHECKOUT_REFUND_IN_PROGRESS",
  ],
  [
    "a cancelled booking whose refund is owed",
    { ...endedBooking, refundOwedKey: "cancel:appt-1" },
    "being_refunded",
    "CHECKOUT_REFUND_IN_PROGRESS",
  ],
  [
    "a cancelled booking whose refund is still at the gateway",
    { ...endedBooking, refunds: [{ status: "PENDING", amountPaise: 50_000 }] },
    "being_refunded",
    "CHECKOUT_REFUND_IN_PROGRESS",
  ],
  [
    "a capture whose automatic refund has settled",
    {
      ...noBooking,
      description:
        "Auto-refunded: capture amount 49000p ≠ expected 50000p. Booking NOT confirmed.",
    },
    "refunded",
    "CHECKOUT_REFUNDED",
  ],
  [
    "a payment refunded in full, even while a seat row still reads live",
    { refunds: [{ status: "SUCCEEDED", amountPaise: 50_000 }] },
    "refunded",
    "CHECKOUT_REFUNDED",
  ],
  [
    "a capture whose automatic refund gave up",
    {
      ...noBooking,
      description:
        "Auto-refund stuck: capture landed after the seat was released. Booking NOT confirmed.",
    },
    "needs_support",
    "CHECKOUT_NEEDS_SUPPORT",
  ],
  [
    "a capture parked for manual recovery",
    {
      ...noBooking,
      description:
        "REQUIRES_MANUAL_RECOVERY: Trial booking has no trial. Customer charged but booking NOT confirmed.",
    },
    "needs_support",
    "CHECKOUT_NEEDS_SUPPORT",
  ],
  [
    "a paid checkout with no booking and nothing on its way back",
    noBooking,
    "needs_support",
    "CHECKOUT_NEEDS_SUPPORT",
  ],
  [
    "a free seat its holder has left",
    { amountPaise: 0, ...endedBooking },
    "ended",
    "CHECKOUT_BOOKING_ENDED",
  ],
  [
    "a free booking that was removed",
    { amountPaise: 0, ...noBooking },
    "ended",
    "CHECKOUT_BOOKING_ENDED",
  ],
])(
  "%s is answered 409 with its outcome",
  async (_label, over, outcome, errorType) => {
    const { status, body } = await replay(succeeded(over));

    expect(status).toBe(409);
    expect(body).toMatchObject({ outcome, errorType });
    expect(body.success).toBeUndefined();
    expect(body.skipPayment).toBeUndefined();
    // The client's toast: its own title for the outcome, the server's sentence as the body.
    const toast = getErrorToast(body.errorType, body.error, body.code);
    expect(toast.title).not.toBe(getErrorToast("UNKNOWN_ERROR").title);
    expect(toast.description).toBe(body.error);
  },
);

it("a live booking with a partial refund is still booked", async () => {
  const { status, body } = await replay(
    succeeded({ refunds: [{ status: "SUCCEEDED", amountPaise: 10_000 }] }),
  );

  expect(status).toBe(200);
  expect(body.outcome).toBe("booked");
});

/** A seat committed `ageMs` ago whose order was never filled in; a re-bought row keeps an old createdAt, so only the hold dates it. */
const seatAwaitingOrder = (ageMs: number) => ({
  ...pending("WEBINAR", SEAT_CHECKOUT_HOLD_MS - ageMs),
  paymentIntent: "premint_0f8b",
});

it("a seat whose order is still being created asks for a retry", async () => {
  const { status, body } = await replay(seatAwaitingOrder(21_000));

  expect(status).toBe(409);
  expect(body).toMatchObject({
    errorType: "CHECKOUT_IN_PROGRESS",
    retryAfter: 2,
  });
});

it("a seat whose checkout ended before creating its order is a new attempt, never another retry", async () => {
  mockPaymentFindFirst.mockResolvedValue(seatAwaitingOrder(23_000));

  expect(await replayByIdempotencyKey("user-1", "ck_abc12345", "fp")).toEqual({
    newAttempt: "order_never_created",
    lastTotalPaise: 50_000,
    paymentId: "pay-1",
    paymentIntent: "premint_0f8b",
  });
});

it("says a charge was taken only when one was", async () => {
  const charged = await replay(succeeded(noBooking));
  const free = await replay(succeeded({ amountPaise: 0, ...endedBooking }));

  expect(charged.body.error).toMatch(/You were charged/);
  expect(free.body.error).toBe(
    "This booking has ended and nothing was charged. Refresh the page to book again.",
  );
});

it("a free seat that is still live is booked", async () => {
  const { status, body } = await replay(succeeded({ amountPaise: 0 }));

  expect(status).toBe(200);
  expect(body).toMatchObject({ outcome: "booked", skipPayment: true });
});

it.each([
  ["a seat", "WEBINAR", 3 * 60_000],
  ["a class seat", "CLASS", 3 * 60_000],
  ["a consultation", "CONSULTATION", 0],
] as const)(
  "%s's open checkout resumes with the gateway deadline a fresh attempt answers",
  async (_label, appointmentType, graceMs) => {
    const row = pending(appointmentType, 10 * 60_000);
    const { status, body } = await replay(row);

    expect(status).toBe(200);
    expect(body).toMatchObject({ reused: true, orderId: "order_x" });
    expect(body.holdExpiresAt).toBe(
      new Date(row.expiresAt.getTime() - graceMs).toISOString(),
    );
  },
);

it.each([
  ["a consultation past its hold", "CONSULTATION", -60_000],
  ["a seat past its hold", "WEBINAR", -60_000],
  // The hold still counts the seat, but the payment sheet can no longer open.
  ["a seat inside its capture grace", "WEBINAR", 60_000],
] as const)(
  "%s is refused 409 CHECKOUT_HOLD_EXPIRED, not resumed",
  async (_label, appointmentType, expiresInMs) => {
    const { status, body } = await replay(
      pending(appointmentType, expiresInMs),
    );

    expect(status).toBe(409);
    expect(body).toMatchObject({ errorType: "CHECKOUT_HOLD_EXPIRED" });
    expect(body.reused).toBeUndefined();
    // A late capture can still land, so the copy never says nothing was charged.
    expect(body.error).not.toMatch(/not charged|nothing was charged/i);
    expect(getErrorToast(body.errorType, body.error).title).toBe(
      "Your reserved time ran out",
    );
  },
);
