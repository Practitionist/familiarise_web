/**
 * The pay-link sweep reads a lapsed approval, and the learner's pay page
 * reissues the link (a fresh order with a new deadline on the same Payment row)
 * before the sweep's lapse transaction runs. The lapse CAS repeats "no order
 * still live", so the request stays payable and the fresh order stays PENDING.
 */
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { seedConsultee, seedHost, seedOneToOne } from "./harness";

jest.mock("../../../lib/payments/index", () => ({
  __esModule: true,
  createPaymentIntent: jest.fn(),
  cancelPaymentIntent: jest.fn(async () => undefined),
}));
jest.mock("../../../lib/booking/expiry-notices", () => ({
  __esModule: true,
  notifyConsulteeRequestExpired: jest.fn(async () => undefined),
}));
jest.mock("../../../lib/novu", () => {
  const noop = jest.fn(async () => []);
  return new Proxy(
    {},
    {
      get: (_target, prop) =>
        prop === "then" ? undefined : prop === "__esModule" ? true : noop,
    },
  );
});
jest.mock("../../../lib/email", () => {
  const noop = jest.fn(async () => ({ success: true }));
  return new Proxy(
    {},
    {
      get: (_target, prop) =>
        prop === "then" ? undefined : prop === "__esModule" ? true : noop,
    },
  );
});

import { cleanupExpiredApprovalPendingPayments } from "../../../scripts/payments/cleanup-abandoned-payments";

const MIN = 60_000;

/** An approved, unpaid 1:1 whose order lapsed a minute ago: the sweep's cohort. */
async function seedLapsedApproval() {
  const host = await seedHost();
  const consultee = await seedConsultee();
  const startsAt = new Date(Date.now() + 3 * 24 * 60 * MIN);
  startsAt.setUTCMinutes(0, 0, 0);
  return seedOneToOne(
    "consultation",
    host,
    consultee,
    { startsAt, endsAt: new Date(startsAt.getTime() + 60 * MIN) },
    {
      status: "APPROVED_PENDING_PAYMENT",
      bookingSource: "REQUEST_SUBMITTED",
      isTentative: true,
      payment: { status: "PENDING", expiresAt: new Date(Date.now() - MIN) },
    },
  );
}

/** The pay page's re-mint: the same row, a fresh order, a deadline ahead. */
function reissue(paymentId: string) {
  return prisma.payment.update({
    where: { id: paymentId },
    data: {
      paymentIntent: `order_reissued_${randomUUID()}`,
      expiresAt: new Date(Date.now() + 24 * 60 * MIN),
    },
  });
}

/** Runs `between` after the sweep's cohort read returns, before its lapse write. */
function afterCohortRead(between: () => Promise<unknown>) {
  const read = prisma.consultation.findMany.bind(prisma.consultation);
  return jest
    .spyOn(prisma.consultation, "findMany")
    .mockImplementationOnce((async (args: Parameters<typeof read>[0]) => {
      const rows = await read(args);
      await between();
      return rows;
    }) as unknown as typeof read);
}

afterEach(() => jest.restoreAllMocks());

describe("the pay-link sweep and a link reissued after its read", () => {
  it("leaves the request payable and the fresh order live", async () => {
    const seeded = await seedLapsedApproval();
    const paymentId = seeded.payment!.id;
    const fresh = { intent: "" };
    afterCohortRead(async () => {
      fresh.intent = (await reissue(paymentId)).paymentIntent;
    });

    const result = await cleanupExpiredApprovalPendingPayments();

    expect(result.errors).toEqual([]);
    expect(result).toMatchObject({ cleanedCount: 0, skippedCount: 1 });
    const request = await prisma.consultation.findUniqueOrThrow({
      where: { id: seeded.consultationId! },
      select: { status: true },
    });
    expect(request.status).toBe("APPROVED_PENDING_PAYMENT");
    const payment = await prisma.payment.findUniqueOrThrow({
      where: { id: paymentId },
      select: { paymentStatus: true, paymentIntent: true },
    });
    expect(payment).toEqual({
      paymentStatus: "PENDING",
      paymentIntent: fresh.intent,
    });
    const holds = await prisma.appointmentOccurrence.count({
      where: {
        appointmentId: seeded.appointmentId,
        isTentative: true,
        deletedAt: null,
      },
    });
    expect(holds).toBeGreaterThan(0);
  }, 30_000);

  it("still lapses a link nobody reissued", async () => {
    const seeded = await seedLapsedApproval();

    const result = await cleanupExpiredApprovalPendingPayments();

    expect(result).toMatchObject({ cleanedCount: 1, skippedCount: 0 });
    const request = await prisma.consultation.findUniqueOrThrow({
      where: { id: seeded.consultationId! },
      select: { status: true },
    });
    expect(request.status).toBe("EXPIRED");
  }, 30_000);
});
