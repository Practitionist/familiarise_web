/**
 * The booking page's money line names what a late capture really does: an
 * order still PENDING past its window confirms the booking while the time is
 * free, and an order the expiry sweep claimed is refunded.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "../../../lib/prisma";
import {
  futureAt,
  HOUR_MS,
  seedLearner,
  seedHost,
  seedOneToOne,
} from "./harness";

vi.mock("../../../lib/payments/core/razorpay", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).emptyOrdersMock(),
);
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
  ).noopModule(),
);
vi.mock("../../../lib/stream/access-revocation", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).chatRevocationMock(),
);
vi.mock("../../../lib/rate-limit", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).rateLimitMock(),
);

import { readAppointmentDetail } from "../../../lib/data/appointment-detail";
import {
  presentationNames,
  toPresentationInput,
} from "../../../lib/appointments/presentation-input";
import { deriveBookingPresentation } from "../../../lib/dashboard/money-state";
import { handlePaymentSuccess } from "../../../lib/payments/webhooks/handlers";
import { cleanupExpiredApprovalPendingPayments } from "../../../scripts/payments/cleanup-abandoned-payments";
import { refundDoor } from "./harness-edges";

/** An approved request whose pay link closed five minutes ago, its time still free. */
async function lapsedApproval() {
  const startsAt = futureAt(4, 10);
  return seedOneToOne(
    "consultation",
    await seedHost(),
    await seedLearner(),
    { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    {
      status: "APPROVED_PENDING_PAYMENT",
      bookingSource: "REQUEST_SUBMITTED",
      isTentative: true,
      payment: {
        status: "PENDING",
        expiresAt: new Date(Date.now() - 5 * 60_000),
      },
    },
  );
}

async function learnerMoneyLine(appointmentId: string) {
  const detail = await readAppointmentDetail(appointmentId);
  if (!detail) throw new Error("no booking");
  return deriveBookingPresentation(
    toPresentationInput(detail, {
      viewerId: "learner",
      names: presentationNames(detail, {
        role: "learner",
        name: "Charlotte",
      }),
      sponsorOrgName: null,
    }),
    "LEARNER",
    { viewerZone: "UTC" },
  ).moneyState.line;
}

async function capture(request: Awaited<ReturnType<typeof lapsedApproval>>) {
  return handlePaymentSuccess(
    request.payment!.paymentIntent,
    request.captureMetadata,
    Number(request.payment!.amountPaise),
  );
}

describe("the money line matches what a late capture does", () => {
  beforeEach(() => void refundDoor.refundBookingPayment.mockClear());

  it("a PENDING order past its window promises no refund, and its capture confirms the booking", async () => {
    const request = await lapsedApproval();

    const line = await learnerMoneyLine(request.appointmentId);
    expect(line).toContain(
      "If your payment still goes through, the booking is confirmed while the time can still be booked",
    );
    expect(line).not.toContain("If you were charged");

    await capture(request);

    const row = await prisma.consultation.findUniqueOrThrow({
      where: { id: request.consultationId! },
      select: { status: true },
    });
    expect(row.status).toBe("APPROVED");
    const payment = await prisma.payment.findUniqueOrThrow({
      where: { id: request.payment!.id },
      select: { paymentStatus: true },
    });
    expect(payment.paymentStatus).toBe("SUCCEEDED");
    expect(refundDoor.refundBookingPayment).not.toHaveBeenCalled();
  }, 30_000);

  it("an order the expiry sweep claimed promises the refund, and its capture is refunded", async () => {
    const request = await lapsedApproval();
    expect((await cleanupExpiredApprovalPendingPayments()).errors).toEqual([]);

    expect(await learnerMoneyLine(request.appointmentId)).toContain(
      "If you were charged, the money is refunded automatically.",
    );

    expect(await capture(request)).toBe("captured_after_release");

    const row = await prisma.consultation.findUniqueOrThrow({
      where: { id: request.consultationId! },
      select: { status: true },
    });
    expect(row.status).toBe("EXPIRED");
    expect(refundDoor.refundBookingPayment).toHaveBeenCalledWith(
      expect.objectContaining({ paymentId: request.payment!.id }),
    );
  }, 30_000);
});
