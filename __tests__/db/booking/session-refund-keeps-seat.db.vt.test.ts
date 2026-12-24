/**
 * A session's refund keeps the seat however it is sent: a ₹8,000 class seat,
 * 8 sessions, whose session 3 is voided while a dispute waits for its figure,
 * so its ₹1,000 waits on an owed marker until the sweep sends it.
 */
import { beforeEach, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { seedHost } from "./harness";
import { seatClassBuyer, seedClassUnderWay } from "./harness-class-series.vt";
import { refundedPaise } from "./harness-refunds.vt";
import { refundDoor } from "./harness-edges.vt";
import { sweepOwed } from "./harness-ban";

vi.mock("../../../lib/auth-helpers", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).opsAdminAuthMock(),
);
vi.mock("../../../lib/backoffice/money-limit", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).moneyBudgetMock(),
);
vi.mock("../../../lib/payments/index", () => ({
  __esModule: true,
  createRefund: async (params: { amount: number }) => ({
    refundId: `rfnd_dbtier_${randomUUID()}`,
    amount: params.amount,
    currency: "INR",
    status: "SUCCEEDED" as const,
  }),
}));
vi.mock("../../../lib/novu", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module.vt")>(
      "../../fixtures/noop-module.vt",
    )
  ).noopModule(),
);
vi.mock("../../../lib/novu/service", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module.vt")>(
      "../../fixtures/noop-module.vt",
    )
  ).noopModule(),
);
vi.mock("../../../lib/novu/stage-then-attempt", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).noFlushMock(),
);
vi.mock("../../../lib/email/render", () => ({
  __esModule: true,
  renderEmail: async () => ({ html: "<p>rendered</p>", text: "rendered" }),
}));
vi.mock("../../../lib/rate-limit", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).rateLimitMock(),
);
vi.mock("../../../lib/stream/access-revocation", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module.vt")>(
      "../../fixtures/noop-module.vt",
    )
  ).noopModule(),
);
import { handleDisputeUpdated } from "../../../app/api/webhooks/utils";
import { settleCancelledSessionForOne } from "../../../scripts/appointments/settle-cancelled-sessions";
import { occurrenceRefundKey } from "../../../lib/booking/class-sessions";

const writer = (await vi.importActual<
  typeof import("../../../lib/payments/operations/booking-refund")
>(
  "../../../lib/payments/operations/booking-refund",
)) as typeof import("../../../lib/payments/operations/booking-refund");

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
