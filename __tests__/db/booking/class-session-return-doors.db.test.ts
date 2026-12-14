/**
 * A class session's money goes back once across a seat's leave, the sweep, the operator's session door and the
 * failed-refund queue, on real Postgres through the real participant DELETE, sweep and refund writer.
 */
import "./harness-seat-leave-route";
import { randomUUID } from "node:crypto";
import { HOUR_MS, seedHost } from "./harness";
import { seedClassUnderWay } from "./harness-class-series";
import { refundedPaise, refundOnRowsEachTest } from "./harness-refunds";
import { shownSeatTerms } from "./harness-seat-leave";
import {
  atClock,
  leaveSeat,
  seatPaidWith,
  startOf,
  type SeatRef,
} from "./harness-seat-leave-route";

const mockCreateRefund = jest.fn(async (params: { amount: number }) => ({
  refundId: `rfnd_dbtier_${globalThis.crypto.randomUUID()}`,
  amount: params.amount,
  currency: "INR",
  status: "PENDING",
}));
jest.mock("../../../lib/payments/index", () => ({
  ...jest.requireActual("../../../lib/payments/index"),
  __esModule: true,
  // The gateway takes each refund and settles it later.
  createRefund: (params: { amount: number }) => mockCreateRefund(params),
}));
jest.mock("../../../lib/cron/with-cron-lock", () =>
  jest.requireActual("./harness-edges").cronLockPassThroughMock(),
);
jest.mock("../../../lib/novu/stage-then-attempt", () =>
  jest.requireActual("./harness-edges").noFlushMock(),
);

import { occurrenceRefundKey } from "../../../lib/booking/class-sessions";
import { assertSessionRefundable } from "../../../lib/backoffice/refund-doors";

const UNIT = 100_000;

type RefundWriter = (input: {
  paymentId: string;
  amountPaise: number;
  reason: string;
  initiatedByUserId: string | null;
  dedupeKey: string;
  keepSeatIfPartial: boolean;
  settlesOwedByHand: boolean;
}) => Promise<{ amountRefundedPaise: number }>;

/** The real writer, as the operator's refund door calls it; the seat's own leave refunds through the row double. */
const writer = jest.requireActual(
  "../../../lib/payments/operations/booking-refund",
) as { refundBookingPayment: RefundWriter };

refundOnRowsEachTest();
beforeEach(() => mockCreateRefund.mockClear());
afterEach(() => jest.useRealTimers());

/** A class of `sessions` sessions for `price`, `delivered` of them held, and a card seat sold every session. */
async function cardSeatOnClass(
  price: number,
  sessions: number,
  delivered: number,
) {
  const host = await seedHost();
  const cls = await seedClassUnderWay(host, { price, sessions, delivered });
  const paid = await seatPaidWith(cls.appointmentId, {
    amount: price,
    originalAmount: price,
    paymentIntent: `order_dbtier_${randomUUID()}`,
    sessionsPurchased: sessions,
  });
  const seat: SeatRef = {
    kind: "class",
    eventId: cls.classId,
    userId: paid.userId,
  };
  return { cls, seat, paymentId: paid.paymentId };
}

it("a ₹3,000 seat with session 1 held leaves with notice for ₹2,000 after the operator's door checked session 2 and before its refund is reserved: the operator's refund is refused", async () => {
  const { cls, seat, paymentId } = await cardSeatOnClass(3 * UNIT, 3, 1);
  const session2 = cls.occurrenceIds[1];
  const dedupeKey = occurrenceRefundKey(session2, paymentId);

  // The operator's door checks session 2 while the seat is live.
  await assertSessionRefundable({
    paymentId,
    occurrenceId: session2,
    dedupeKey,
    amountPaise: UNIT,
  });

  // Before its refund is reserved, the learner leaves with sessions 2 and 3 both 24 hours or more away.
  atClock((await startOf(session2)).getTime() - 30 * HOUR_MS);
  expect((await leaveSeat(seat, await shownSeatTerms(seat))).status).toBe(200);
  jest.useRealTimers();
  expect(await refundedPaise(paymentId)).toBe(2 * UNIT);

  // The operator's request resumes into the refund writer.
  await expect(
    writer.refundBookingPayment({
      paymentId,
      amountPaise: UNIT,
      reason: "ops refund: database tier",
      initiatedByUserId: null,
      dedupeKey,
      keepSeatIfPartial: true,
      settlesOwedByHand: true,
    }),
  ).rejects.toThrow();
  expect(mockCreateRefund).not.toHaveBeenCalled();
  expect(await refundedPaise(paymentId)).toBe(2 * UNIT);
});
