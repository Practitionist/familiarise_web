/**
 * @vitest-environment node
 */

/**
 * Every door that frees a held seat tells the waitlist at the instant it has
 * the seat, never at one read before it waited: here each door waits on the
 * seat row across the webinar's start, so the notice is judged after it.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const BEFORE = "2027-03-20T09:59:30.000Z";
const AFTER = new Date("2027-03-20T10:00:30.000Z");

const stageSeatOpenedNotices = vi.hoisted(() =>
  vi.fn(async (..._args: unknown[]) => ({ pages: [], emails: [] })),
);
vi.mock("../../lib/booking/event-waitlist", () => ({
  stageSeatOpenedNotices: (...args: unknown[]) =>
    stageSeatOpenedNotices(...args),
  finishSeatOpenedNotices: vi.fn(async () => undefined),
}));
/** The seat row another writer held: once it lets go, the clock has passed the start. */
const releaseSeat = vi.hoisted(() => vi.fn());
vi.mock("../../lib/booking/participants", async () => ({
  ...(await vi.importActual<typeof import("../../lib/booking/participants")>(
    "../../lib/booking/participants",
  )),
  releaseParticipant: () => releaseSeat(),
}));
vi.mock("../../lib/booking/pending-payment-expiry", () => ({
  expirePendingPaymentsInTx: async () => ({ expired: 1, gatewayCancels: [] }),
  cancelGatewayOrders: async () => undefined,
}));
vi.mock("../../utils/appointmentlock", async () => ({
  ...(await vi.importActual<typeof import("../../utils/appointmentlock")>(
    "../../utils/appointmentlock",
  )),
  withAppointmentLock: (_id: string, run: (lock: object) => unknown) => run({}),
  renewAppointmentLock: async () => undefined,
}));
vi.mock("../../lib/payments/core/razorpay", () => ({
  readRazorpayOrderHolding: async () => ({ kind: "empty", onlyFailed: false }),
}));
vi.mock("../../scripts/payments/cleanup-abandoned-payments", () => ({
  cancelPaymentIntent: async () => "no_live_payment",
}));
vi.mock("../../lib/referrals/service", () => ({
  reverseCreditsForPayment: async () => 0,
}));
vi.mock("../../lib/payments/checkout/discount-use", () => ({
  returnDiscountUse: async () => undefined,
}));
vi.mock("../../lib/api/organizations/program-helpers", () => ({
  reverseBookingUtilization: async () => undefined,
}));
vi.mock("../../lib/booking/extra-session-seats", () => ({
  syncExtraSeats: async () => undefined,
}));
vi.mock("../../lib/booking/seat-removed-notice", () => ({
  notifySeatRemoved: async () => undefined,
}));
vi.mock("../../lib/stream/access-revocation", () => ({
  persistConductBlockInTx: async () => null,
  persistSeatRevocationInTx: async () => null,
  revokeEndedSeatAccess: async () => undefined,
  syncConductCallBlock: async () => undefined,
}));
vi.mock("../../lib/support/conduct-removal-case", () => ({
  holdSeatEarningsTx: async () => false,
  openOrJoinConductRemovalCaseTx: async () => ({
    id: "case-1",
    referenceNumber: "FAM-1",
  }),
}));

/** One webinar appointment and the learner's unpaid order on it, whose window has closed. */
const db = vi.hoisted(() => {
  const appointment = {
    id: "appt-1",
    deletedAt: null,
    organizationId: null,
    consultation: null,
    mentorship: null,
    trial: null,
    webinar: { id: "web-1", webinarPlan: { title: "Intro to Python" } },
    class: null,
    webinarId: "web-1",
    classId: null,
    participants: [{ id: "seat-1" }],
    rescheduleRequests: [],
  };
  const payment = {
    id: "pay-1",
    userId: "learner-1",
    paymentStatus: "PENDING",
    paymentIntent: "order_1",
    paymentGateway: "RAZORPAY",
    isMockPayment: false,
    expiresAt: new Date("2027-03-20T09:00:00.000Z"),
    description: null,
    appointment,
  };
  const client = {
    appointment: {
      findUnique: async () => appointment,
      findFirst: async () => appointment,
    },
    payment: {
      findUnique: async () => payment,
      findMany: async ({ where }: { where: { paymentStatus?: string } }) =>
        where.paymentStatus === "SUCCEEDED" ? [] : [payment],
      updateMany: async () => ({ count: 1 }),
    },
  };
  return {
    ...client,
    $transaction: (run: (tx: typeof client) => unknown) => run(client),
  };
});
vi.mock("../../lib/prisma", () => ({ __esModule: true, default: db }));

import { abandonBooking } from "@/lib/booking/abandon";
import { removeAttendeeForConduct } from "@/lib/booking/conduct-removal";
import { closeOrderForRequestAgain } from "@/lib/booking/request-again";
import { cancelPendingCheckout } from "@/lib/payments/operations/cancel-pending";
import { freezeDateAt } from "../fixtures/frozen-date";

beforeEach(() => {
  freezeDateAt(BEFORE);
  releaseSeat.mockImplementation(async () => {
    vi.setSystemTime(AFTER);
    return 1;
  });
});
afterEach(() => vi.useRealTimers());

const seat = { appointmentId: "appt-1", userId: "learner-1" };

it.each([
  ["giving up an unpaid seat", () => abandonBooking(seat)],
  ["asking for the booking again", () => closeOrderForRequestAgain(seat)],
  [
    "cancelling the checkout",
    () => cancelPendingCheckout({ paymentId: "pay-1", userId: "learner-1" }),
  ],
  [
    "a removal for conduct",
    () =>
      removeAttendeeForConduct({
        appointmentId: "appt-1",
        targetUserId: "learner-1",
        actorUserId: "host-1",
        reason: "HARASSMENT",
        authorizeTx: async () => true,
      }),
  ],
])("%s judges the notice after its wait on the seat", async (_door, run) => {
  await run();

  expect(stageSeatOpenedNotices).toHaveBeenCalledExactlyOnceWith(
    expect.anything(),
    "appt-1",
    AFTER,
  );
  stageSeatOpenedNotices.mockClear();
});
