/**
 * A class session's money goes back once across a seat's leave, the sweep, the operator's session door and the
 * failed-refund queue, on real Postgres through the real participant DELETE, sweep and refund writer.
 */
import "./harness-seat-leave-route";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { HOUR_MS, seedHost } from "./harness";
import { seedClassUnderWay } from "./harness-class-series";
import { refundedPaise, refundOnRowsEachTest } from "./harness-refunds";
import { shownSeatTerms } from "./harness-seat-leave";
import {
  atClock,
  DAY_MS,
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
import { readRefundNeedsHuman } from "../../../lib/backoffice/needs-human";
import { handleRefundCreated } from "../../../app/api/webhooks/utils";
import { settleCancelledSessionForOne } from "../../../scripts/appointments/settle-cancelled-sessions";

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
const door = jest.requireMock(
  "../../../lib/payments/operations/booking-refund",
) as { refundBookingPayment: jest.Mock };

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

/** The operator's session door: its check, then its refund through the real writer. */
async function operatorRefundsSession(
  paymentId: string,
  occurrenceId: string,
  amountPaise: number,
) {
  const dedupeKey = occurrenceRefundKey(occurrenceId, paymentId);
  await assertSessionRefundable({
    paymentId,
    occurrenceId,
    dedupeKey,
    amountPaise,
  });
  return writer.refundBookingPayment({
    paymentId,
    amountPaise,
    reason: "ops refund: database tier",
    initiatedByUserId: null,
    dedupeKey,
    keepSeatIfPartial: true,
    settlesOwedByHand: true,
  });
}

/** The host cancelled `occurrenceId` fifteen days back, past its make-up window. */
const cancelledLongAgo = (occurrenceId: string) =>
  prisma.appointmentOccurrence.update({
    where: { id: occurrenceId },
    data: {
      completionStatus: "CANCELLED",
      hostCancelledAt: new Date(Date.now() - 15 * DAY_MS),
    },
  });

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

it("session 2's ₹333.33 is answered PENDING, the learner leaves for ₹666.67, then session 2's refund fails: the listed item's session door returns ₹333.33 once and the item leaves", async () => {
  const { cls, seat, paymentId } = await cardSeatOnClass(UNIT, 3, 0);
  const session2 = cls.occurrenceIds[1];
  await cancelledLongAgo(session2);
  // The gateway takes session 2's refund but has not settled it.
  door.refundBookingPayment.mockImplementationOnce(
    async (args: {
      paymentId: string;
      amountPaise: number;
      dedupeKey: string;
    }) => {
      const row = await prisma.refund.create({
        data: {
          paymentId: args.paymentId,
          amountPaise: BigInt(args.amountPaise),
          status: "PENDING",
          refundId: `rfnd_pending_${randomUUID()}`,
          dedupeKey: args.dedupeKey,
          paymentGateway: "RAZORPAY",
        },
      });
      return {
        refundId: row.id,
        amountRefundedPaise: args.amountPaise,
        rail: "GATEWAY" as const,
        status: "PENDING" as const,
      };
    },
  );
  expect((await settleCancelledSessionForOne(session2)).stamped).toBe(1);
  const pending = await prisma.refund.findFirstOrThrow({
    where: { paymentId },
    select: { refundId: true, amountPaise: true },
  });
  expect(Number(pending.amountPaise)).toBe(33_333);

  atClock((await startOf(cls.occurrenceIds[0])).getTime() - 30 * HOUR_MS);
  expect((await leaveSeat(seat, await shownSeatTerms(seat))).status).toBe(200);
  jest.useRealTimers();
  expect(await refundedPaise(paymentId)).toBe(UNIT);

  const order = await prisma.payment.findUniqueOrThrow({
    where: { id: paymentId },
    select: { paymentIntent: true },
  });
  await handleRefundCreated(
    pending.refundId,
    order.paymentIntent,
    33_333,
    "INR",
    "failed",
  );
  expect(await refundedPaise(paymentId)).toBe(66_667);
  const listed = async () =>
    (await readRefundNeedsHuman()).filter((i) => i.paymentId === paymentId);
  expect(await listed()).toEqual([
    expect.objectContaining({
      kind: "held-paid-seat",
      occurrenceId: session2,
    }),
  ]);

  // The item's preset: the session door under session 2's own key, for the failed ₹333.33, sent twice.
  await operatorRefundsSession(paymentId, session2, 33_333);
  await operatorRefundsSession(paymentId, session2, 33_333);

  expect(await refundedPaise(paymentId)).toBe(UNIT);
  expect(await listed()).toEqual([]);
});
