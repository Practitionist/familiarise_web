/**
 * A session's refund keeps the seat however it is sent: a ₹8,000 class seat,
 * 8 sessions, whose session 3 is voided while a dispute waits for its figure,
 * so its ₹1,000 waits on an owed marker until the sweep sends it.
 */
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { seedHost } from "./harness";
import { seatClassBuyer, seedClassUnderWay } from "./harness-class-series";
import { refundedPaise } from "./harness-refunds";
import { refundDoor } from "./harness-edges";
import { sweepOwed } from "./harness-ban";

jest.mock("../../../lib/auth-helpers", () =>
  jest.requireActual("./harness-edges").opsAdminAuthMock(),
);
jest.mock("../../../lib/backoffice/money-limit", () =>
  jest.requireActual("./harness-edges").moneyBudgetMock(),
);
jest.mock("../../../lib/payments/index", () => ({
  __esModule: true,
  createRefund: async (params: { amount: number }) => ({
    refundId: `rfnd_dbtier_${randomUUID()}`,
    amount: params.amount,
    currency: "INR",
    status: "SUCCEEDED" as const,
  }),
}));
jest.mock("../../../lib/novu", () =>
  jest.requireActual("../../fixtures/noop-module").noopModule(),
);
jest.mock("../../../lib/novu/service", () =>
  jest.requireActual("../../fixtures/noop-module").noopModule(),
);
jest.mock("../../../lib/novu/stage-then-attempt", () =>
  jest.requireActual("./harness-edges").noFlushMock(),
);
jest.mock("../../../lib/email/render", () => ({
  __esModule: true,
  renderEmail: async () => ({ html: "<p>rendered</p>", text: "rendered" }),
}));
jest.mock("../../../lib/rate-limit", () =>
  jest.requireActual("./harness-edges").rateLimitMock(),
);
jest.mock("../../../lib/stream/access-revocation", () =>
  jest.requireActual("../../fixtures/noop-module").noopModule(),
);
import { handleDisputeUpdated } from "../../../app/api/webhooks/utils";
import { settleCancelledSessionForOne } from "../../../scripts/appointments/settle-cancelled-sessions";
import { occurrenceRefundKey } from "../../../lib/booking/class-sessions";

const writer = jest.requireActual(
  "../../../lib/payments/operations/booking-refund",
) as typeof import("../../../lib/payments/operations/booking-refund");

const CLASS = { price: 800_000, sessions: 8, delivered: 2 };
const DAY_MS = 86_400_000;

// Every refund, the sweep's included, goes through the real writer, which decides the seat.
beforeEach(() => {
  refundDoor.refundBookingPayment.mockReset();
  refundDoor.refundBookingPayment.mockImplementation(
    writer.refundBookingPayment,
  );
});

it("session 3's ₹1,000 waits on its marker through a dispute, then the sweep sends it: the seat stays confirmed and sessions 4 to 8 stay its own", async () => {
  const host = await seedHost();
  const cls = await seedClassUnderWay(host, CLASS);
  const seat = await seatClassBuyer(cls, CLASS);
  const dispute = await prisma.dispute.create({
    data: {
      paymentId: seat.paymentId,
      amountPaise: BigInt(CLASS.price),
      reason: "fraud",
      status: "NEEDS_RESPONSE",
      disputeId: `disp_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
    },
  });
  await handleDisputeUpdated(dispute.disputeId, "closed", null, null, null);
  const s3 = cls.occurrenceIds[CLASS.delivered];
  const startsAt = new Date(Date.now() - 16 * DAY_MS);
  const voidedAt = new Date(Date.now() - 15 * DAY_MS);
  await prisma.appointmentOccurrence.update({
    where: { id: s3 },
    data: {
      startsAt,
      endsAt: new Date(startsAt.getTime() + 60 * 60_000),
      completionStatus: "VOIDED",
      outcome: "PLATFORM_OUTAGE",
      outcomeAt: voidedAt,
      voidedAt,
    },
  });
  await settleCancelledSessionForOne(s3);
  const key = occurrenceRefundKey(s3, seat.paymentId);
  expect(
    await prisma.payment.findUniqueOrThrow({
      where: { id: seat.paymentId },
      select: { refundOwedKey: true, refundOwedPaise: true },
    }),
  ).toMatchObject({ refundOwedKey: key, refundOwedPaise: 100_000 });

  await handleDisputeUpdated(dispute.disputeId, "closed", null, null, 0);
  await sweepOwed(seat.paymentId);

  const [refund] = await prisma.refund.findMany({
    where: { paymentId: seat.paymentId },
    select: {
      dedupeKey: true,
      amountPaise: true,
      metadata: true,
      endsSeat: true,
    },
  });
  expect(refund.dedupeKey).toBe(key);
  expect(Number(refund.amountPaise)).toBe(100_000);
  expect(refund.metadata).toMatchObject({ seatIntent: { keepSeat: true } });
  expect(refund.endsSeat).toBe(false);
  expect(await refundedPaise(seat.paymentId)).toBe(100_000);
  expect(
    await prisma.appointmentParticipant.findFirstOrThrow({
      where: { paymentId: seat.paymentId },
      select: { status: true },
    }),
  ).toEqual({ status: "CONFIRMED" });
  expect(
    await prisma.appointmentOccurrence.count({
      where: {
        id: { in: cls.occurrenceIds.slice(CLASS.delivered + 1) },
        completionStatus: "SCHEDULED",
        deletedAt: null,
      },
    }),
  ).toBe(5);
});
