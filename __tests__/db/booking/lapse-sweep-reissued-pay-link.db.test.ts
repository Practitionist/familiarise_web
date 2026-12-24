/**
 * The pay-link sweep reads a lapsed approval, and the learner's pay page
 * reissues the link (a fresh order with a new deadline on the same Payment row)
 * before the sweep's lapse transaction runs. The lapse CAS repeats "no order
 * still live", so the request stays payable and the fresh order stays PENDING.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { seedLearner, seedHost, seedOneToOne } from "./harness";

vi.mock("../../../lib/payments/core/razorpay", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).emptyOrdersMock(),
);
vi.mock("../../../lib/payments/index", () => ({
  __esModule: true,
  createPaymentIntent: vi.fn(),
  cancelPaymentIntent: vi.fn(async () => undefined),
}));
vi.mock("../../../lib/booking/expiry-notices", () => ({
  __esModule: true,
  notifyLearnerRequestExpired: vi.fn(async () => undefined),
  PAY_LINK_LAPSED_REASON: undefined,
}));
vi.mock("../../../lib/novu", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module")>(
      "../../fixtures/noop-module",
    )
  ).noopModule(),
);
vi.mock("../../../lib/email", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module")>(
      "../../fixtures/noop-module",
    )
  ).noopModule({
    success: true,
  }),
);

import { cleanupExpiredApprovalPendingPayments } from "../../../scripts/payments/cleanup-abandoned-payments";

const MIN = 60_000;
const HOUR = 60 * MIN;

/** A one-hour session on the hour, three days out. */
function sessionInThreeDays() {
  const startsAt = new Date(Math.ceil(Date.now() / HOUR) * HOUR + 72 * HOUR);
  return { startsAt, endsAt: new Date(startsAt.getTime() + HOUR) };
}

/** An approved, unpaid 1:1 whose order lapsed a minute ago: the sweep's cohort. */
async function seedLapsedApproval() {
  return seedOneToOne(
    "consultation",
    await seedHost(),
    await seedLearner(),
    sessionInThreeDays(),
    {
      status: "APPROVED_PENDING_PAYMENT",
      bookingSource: "REQUEST_SUBMITTED",
      isTentative: true,
      payment: { status: "PENDING", expiresAt: new Date(Date.now() - MIN) },
    },
  );
}

const requestStatus = async (consultationId: string) =>
  (
    await prisma.consultation.findUniqueOrThrow({
      where: { id: consultationId },
      select: { status: true },
    })
  ).status;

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
  return vi
    .spyOn(prisma.consultation, "findMany")
    .mockImplementationOnce((async (args: Parameters<typeof read>[0]) => {
      const rows = await read(args);
      await between();
      return rows;
    }) as unknown as typeof read);
}

afterEach(() => vi.restoreAllMocks());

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
    expect(await requestStatus(seeded.consultationId!)).toBe(
      "APPROVED_PENDING_PAYMENT",
    );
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

    expect(result.errors).toEqual([]);
    expect(await requestStatus(seeded.consultationId!)).toBe("EXPIRED");
  }, 30_000);
});
