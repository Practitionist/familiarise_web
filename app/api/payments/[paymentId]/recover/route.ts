/**
 * Payment Recovery Endpoint
 *
 * Refunds a SUCCEEDED booking payment that has no booking linked, in full and once. Such a payment is never
 * booked: nothing on it proves the time is still free. A payment with its booking is refunded by Issue refund.
 */

import * as Sentry from "@sentry/nextjs";
import { NextRequest, NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { PaymentStatus, PlatformRole } from "@prisma/client";

import { getSession } from "@/lib/auth-server";
import { assertMoneyOpsBudget } from "@/lib/backoffice/money-limit";
import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { refundInFlightOr } from "@/lib/backoffice/refund-doors";
import {
  assertTypedConfirm,
  typedConfirmShape,
} from "@/lib/backoffice/typed-confirm-door";
import { refundBookingPayment } from "@/lib/payments/operations/booking-refund";
import { noBookingRefundReason } from "@/lib/payments/operations/refund-cause";
import { unreturnedCaptureWhere } from "@/lib/payments/webhooks/auto-refund-marker";
import { resolveCaptureRail } from "@/lib/payments/webhooks/capture-rail";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";
import { needsTypedConfirm, TYPED_CONFIRM_WORDS } from "@/lib/ui/typed-confirm";

// ============================================================================
// GET - Fetch the payment before refunding it
// ============================================================================

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ paymentId: string }> },
) {
  try {
    // Authenticate admin/staff
    const session = await getSession();
    if (
      !session?.user?.id ||
      (session.user.role !== PlatformRole.ADMIN &&
        session.user.role !== PlatformRole.STAFF)
    ) {
      return NextResponse.json(
        { error: "Unauthorized - Admin access required" },
        { status: 403 },
      );
    }

    const { paymentId } = await params;

    // Fetch payment with full details
    // join-loading: allow whole-row money read, deferred to an explicit-select rewrite
    const payment = await prisma.payment.findUnique({
      where: { id: paymentId },
      include: {
        user: {
          include: {
            learnerProfile: true,
          },
        },
        appointment: {
          include: {
            consultation: true,
            mentorship: true,
            webinar: true,
            class: true,
          },
        },
      },
    });

    if (!payment) {
      return NextResponse.json({ error: "Payment not found" }, { status: 404 });
    }

    return NextResponse.json({
      payment: {
        id: payment.id,
        amountPaise: payment.amountPaise,
        currency: SETTLEMENT_CURRENCY,
        paymentIntent: payment.paymentIntent,
        paymentStatus: payment.paymentStatus,
        description: payment.description,
        userId: payment.userId,
        appointmentId: payment.appointmentId,
        createdAt: payment.createdAt,
        hasAppointment: !!payment.appointment,
      },
    });
  } catch (error) {
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "payments" } },
    );
    console.error("Error fetching payment for recovery:", error);
    return NextResponse.json(
      { error: "Failed to fetch payment details" },
      { status: 500 },
    );
  }
}

// ============================================================================
// POST - Refund a payment that has no booking
// ============================================================================

/** The payment, when this door may refund it; otherwise the refusal the operator reads. */
async function refundableUnbooked(paymentId: string) {
  const payment = await prisma.payment.findUnique({
    where: { id: paymentId, deletedAt: null },
    select: {
      id: true,
      paymentIntent: true,
      paymentStatus: true,
      amountPaise: true,
      appointmentId: true,
    },
  });
  if (!payment) {
    throw new OpsRefusal("PAYMENT_NOT_FOUND", "Payment not found.", 404);
  }
  if (payment.paymentStatus !== PaymentStatus.SUCCEEDED) {
    throw new OpsRefusal(
      "PAYMENT_NOT_SUCCEEDED",
      "Only a completed payment can be refunded.",
      400,
    );
  }
  if (payment.appointmentId) {
    throw new OpsRefusal(
      "PAYMENT_HAS_BOOKING",
      "This payment has a booking. Open the payment and use Issue refund.",
    );
  }
  const { rail } = await resolveCaptureRail(prisma, payment.paymentIntent);
  if (rail !== "booking") {
    throw new OpsRefusal(
      "NOT_A_BOOKING_PAYMENT",
      "This payment was not for a booking, so it has none by design. Open the payment and use Issue refund.",
    );
  }
  const unreturned = await prisma.payment.count({
    where: { id: payment.id, ...unreturnedCaptureWhere },
  });
  if (unreturned === 0) {
    throw new OpsRefusal(
      "PAYMENT_RETURNED",
      "This payment was already refunded, is being refunded, or has an open or lost dispute. Nothing was sent.",
    );
  }
  return payment;
}

export const POST = withOpsAction(
  "payments.manage",
  "payment.recover",
  typedConfirmShape,
  {
    mode: "gateway",
    target: ({ params }) => ({ kind: "Payment", id: params.paymentId }),
    run: async ({ params, body, actor }) => {
      const { id: paymentId, amountPaise } = await refundableUnbooked(
        params.paymentId,
      );
      assertTypedConfirm(
        body.confirm,
        TYPED_CONFIRM_WORDS.refund,
        needsTypedConfirm(amountPaise),
      );
      await assertMoneyOpsBudget(actor.userId);
      // One key per payment: two operators, or two clicks, make one refund.
      const dedupeKey = `recover-refund:${paymentId}`;
      const refund = await refundBookingPayment({
        paymentId,
        reason: noBookingRefundReason(body.reason),
        initiatedByUserId: actor.userId,
        dedupeKey,
      }).catch((err: unknown) =>
        refundInFlightOr(err, dedupeKey, { paymentId }),
      );
      return {
        target: { kind: "Payment", id: paymentId },
        after: { ...refund },
        response: {
          success: true,
          message:
            refund.status === "PENDING"
              ? "The refund is on its way. The payment had no booking."
              : "Refunded in full. The payment had no booking.",
          refund,
        },
      };
    },
  },
  { stepUp: true },
);
