import * as Sentry from "@sentry/nextjs";
import { NextRequest, NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { isCaptureDeferred } from "@/lib/payments/webhooks/capture-time";
import { captureToApply } from "@/lib/payments/webhooks/order-holding";
import {
  autoRefundMoneyState,
  HOLD_RELEASED_NOTE,
} from "@/lib/payments/webhooks/auto-refund-marker";
import { requireApiAuth } from "@/lib/auth-helpers";
import { describeViewerZone } from "@/lib/time/viewer-zone";
import {
  getRazorpayClient,
  withRazorpaySdkTimeout,
} from "@/lib/payments/core/razorpay";
import { routeCapturedPayment } from "@/app/api/webhooks/razorpay-dispatch";
import {
  gatewayPaymentTime,
  razorpayNotesSchema,
} from "@/schemas/webhooks/razorpay";
import { applyRateLimit, checkoutLimiter } from "@/lib/rate-limit";
import {
  deriveBookingPresentation,
  type BookingStateKind,
  type MoneyStateKind,
} from "@/lib/dashboard/money-state";
import type { Prisma } from "@prisma/client";
import {
  calendarLinks,
  holdsCalendarSeat,
  nextSessionAhead,
} from "@/lib/appointments/calendar-links";
import { planTitleOrSessionLabel } from "@/lib/novu/humanize";
import { scheduleAfter } from "@/lib/api/after-safe";
import {
  confirmDeadline,
  confirmGatewayTimeout,
  settledBy,
} from "@/lib/payments/checkout/request-deadline";
import {
  SETTLEMENT_CURRENCY,
  withPlanCurrency,
  withAmountCurrency,
} from "@/lib/payments/settlement-currency";

/**
 * #1586 P1-J07/J08 — what the buyer's booking actually is once the money is
 * SUCCEEDED, so the success page can stop inferring "confirmed" from the
 * payment status alone (true for the #827 loser and the amount-mismatch case).
 * #1675 — the same derivation the dashboard reads (lib/dashboard/money-state).
 */
export type BookingState = BookingStateKind;
export type MoneyState = MoneyStateKind;

const VERIFY_INCLUDE = {
  appointment: {
    include: {
      consultation: { include: { consultationPlan: true, requestedBy: true } },
      mentorship: { include: { mentorshipPlan: true, requestedBy: true } },
      webinar: { include: { webinarPlan: true } },
      class: { include: { classPlan: true } },
      occurrences: true,
    },
  },
} satisfies Prisma.PaymentInclude;

function loadVerifyPayment(paymentIntent: string) {
  return prisma.payment.findUnique({
    where: { paymentIntent },
    include: VERIFY_INCLUDE,
  });
}

// Typed off the extended client, whose BigInt columns surface as number.
type VerifyPayment = NonNullable<Awaited<ReturnType<typeof loadVerifyPayment>>>;

/** Null = the pipeline has not landed yet; the page keeps its "confirming" copy. */
async function deriveBookingState(
  payment: VerifyPayment,
  viewerZone: string,
): Promise<{ bookingState: BookingState; moneyState: MoneyState } | null> {
  const appointment = payment.appointment;
  if (!appointment) return null;
  // One extra round-trip: a Phase-2 auto-refund (#837) is the only sign the
  // buyer's money is coming back while paymentStatus still says SUCCEEDED;
  // the legs say whether an organisation funded it.
  const { refunds, legs } = await prisma.payment.findUniqueOrThrow({
    relationLoadStrategy: "join",
    where: { id: payment.id },
    select: {
      refunds: {
        where: { status: { in: ["PENDING", "SUCCEEDED"] } },
        select: { status: true, amountPaise: true },
      },
      legs: { select: { source: true, amountPaise: true } },
    },
  });
  const request = appointment.consultation ?? appointment.mentorship;
  const presentation = deriveBookingPresentation(
    {
      appointmentType: appointment.appointmentType,
      request: request
        ? {
            status: request.status,
            kind: appointment.consultation ? "CONSULTATION" : "MENTORSHIP",
            requestedAt: request.requestedAt,
          }
        : null,
      occurrences: appointment.occurrences,
      payments: [
        {
          id: payment.id,
          paymentStatus: payment.paymentStatus,
          paymentMethod: payment.paymentMethod,
          paymentGateway: payment.paymentGateway,
          receiptUrl: payment.receiptUrl,
          consumerInvoice: null,
          legs,
          amountPaise: payment.amountPaise,
          taxAmountPaise: payment.taxAmountPaise,
          currency: SETTLEMENT_CURRENCY,
          createdAt: payment.createdAt,
          expiresAt: payment.expiresAt,
        },
      ],
      refunds,
      disputes: [],
      childPayments: [],
      sponsorOrgName: null,
      holdExpiresAt: null,
      names: { payer: "you", expert: "the expert" },
    },
    "LEARNER",
    { viewerZone },
  );
  // #1763 — a terminal outcome (refund underway/done, or the booking itself
  // died) must answer even while unsettled, or the success page polls forever.
  const moneyTerminal: MoneyStateKind[] = ["REFUND_PENDING", "REFUNDED"];
  const bookingTerminal: BookingStateKind[] = [
    "CANCELLED",
    "DECLINED",
    "PAYMENT_LAPSED",
  ];
  if (
    !presentation.settled &&
    !moneyTerminal.includes(presentation.moneyState.state) &&
    !bookingTerminal.includes(presentation.bookingState.state)
  )
    return null;
  return {
    bookingState: presentation.bookingState.state,
    moneyState: presentation.moneyState.state,
  };
}

/** The next confirmed session and its add-to-calendar links, only while the buyer's own seat is paid. */
async function buyerNextSession(
  payment: VerifyPayment,
  derived: { bookingState: BookingState; moneyState: MoneyState } | null,
  userId: string,
) {
  const appointment = payment.appointment;
  if (
    !appointment ||
    derived?.bookingState !== "CONFIRMED" ||
    derived.moneyState === "REFUND_PENDING" ||
    derived.moneyState === "REFUNDED"
  )
    return null;
  const next = nextSessionAhead(
    appointment.occurrences.filter((o) => !o.isTentative),
  );
  if (!next) return null;
  // A group event's sessions outlive one refunded seat, so the buyer's own seat decides.
  if (!(await holdsCalendarSeat(prisma, appointment.id, userId))) return null;
  const title = planTitleOrSessionLabel(
    appointment.consultation?.consultationPlan?.title ??
      appointment.mentorship?.mentorshipPlan?.title ??
      appointment.webinar?.webinarPlan?.title ??
      appointment.class?.classPlan?.title,
    appointment.appointmentType,
  );
  return {
    title,
    startsAt: next.startsAt,
    calendar: calendarLinks({
      appointmentId: appointment.id,
      userId,
      title,
      startsAt: next.startsAt,
      endsAt: next.endsAt,
    }),
  };
}

export async function GET(req: NextRequest) {
  const deadline = confirmDeadline();
  try {
    const razorpayClient = getRazorpayClient();
    // ?sync=true drives routeCapturedPayment, so a banned or revoked session must not reach it.
    const authResult = await requireApiAuth();
    if (authResult.error) return authResult.error;
    const { session } = authResult;

    // Get payment intent from query parameters
    const { searchParams } = new URL(req.url);
    const paymentIntent = searchParams.get("payment_intent");
    // L4 FIX: Optional sync=true to fetch latest status from Razorpay
    const shouldSync = searchParams.get("sync") === "true";

    if (!paymentIntent) {
      return NextResponse.json(
        { error: "Payment intent ID is required" },
        { status: 400 },
      );
    }

    // Find payment record with appointment details
    let payment = await loadVerifyPayment(paymentIntent);

    // The buyer reads one card for both refusals; this line tells staff which one it was (ids only).
    if (!payment) {
      console.warn(
        JSON.stringify({
          event: "checkout.verify.refused",
          reason: "ORDER_NOT_FOUND",
          orderId: paymentIntent,
          userId: session.user.id,
        }),
      );
      return NextResponse.json({ error: "Payment not found" }, { status: 404 });
    }

    // Verify the payment belongs to the authenticated user
    if (payment.userId !== session.user.id) {
      console.warn(
        JSON.stringify({
          event: "checkout.verify.refused",
          reason: "ORDER_OF_ANOTHER_ACCOUNT",
          orderId: paymentIntent,
          paymentId: payment.id,
          userId: session.user.id,
        }),
      );
      return NextResponse.json(
        { error: "Unauthorized access to payment" },
        { status: 403 },
      );
    }

    // L4 FIX: On-demand sync — fetch latest status from Razorpay API.
    // Placed AFTER ownership check to prevent unauthorized status updates.
    //
    // ADR 21 — this used to flip the row to SUCCEEDED with a bare updateMany,
    // which made the later `payment.captured` webhook short-circuit on its
    // already-SUCCEEDED early-return and skip appointment confirmation,
    // earnings, and the `booking:<paymentId>` journal entry. It now drives the
    // same idempotent pipeline the webhook drives, so a sync can only ever
    // produce the complete outcome or none of it.
    // #1592 S-P0-05 / #1599 F-P0-02 — the sync arm drives a gateway read and
    // the confirmation pipeline on the caller's say-so, so it is budgeted.
    // Keyed apart from the checkout POST so the success page's poll cannot
    // starve a checkout; when the budget is spent the gateway is simply not
    // asked and the poller gets the "still processing" 400 it already treats
    // as keep-waiting (checkout-success/page.tsx), with `retryAfter` so it can
    // back off — a bare 429 would be rendered as VERIFICATION_FAILED.
    // An EXPIRED or FAILED order can still be paid at the gateway; the pipeline refunds that capture.
    let syncRetryAfter: number | null = null;
    if (
      shouldSync &&
      payment.paymentStatus !== "SUCCEEDED" &&
      paymentIntent.startsWith("order_") &&
      razorpayClient
    ) {
      const limited = await applyRateLimit(
        checkoutLimiter,
        `verify-sync:${session.user.id}`,
      );
      if (limited) {
        syncRetryAfter = Number(limited.headers.get("Retry-After")) || null;
      }
    }
    // Each gateway read waits at most 8 s of the 18 s; with under 1 s left it is not made.
    const orderWait = confirmGatewayTimeout(deadline);
    if (
      shouldSync &&
      syncRetryAfter === null &&
      orderWait !== null &&
      payment.paymentStatus !== "SUCCEEDED" &&
      paymentIntent.startsWith("order_") &&
      razorpayClient
    ) {
      try {
        const rzpOrder = await withRazorpaySdkTimeout(
          "orders.fetch",
          () => razorpayClient.orders.fetch(paymentIntent),
          orderWait,
        );
        const paymentsWait = confirmGatewayTimeout(deadline);
        if (rzpOrder.status === "paid" && paymentsWait !== null) {
          // Resolve the captured payment so the parity check sees gateway
          // truth. The app writes its notes on the order, so the order's are
          // handed on; the payment's stand in only when the order has none.
          const orderPayments = await withRazorpaySdkTimeout(
            "orders.fetchPayments",
            () => razorpayClient.orders.fetchPayments(paymentIntent),
            paymentsWait,
          );
          const captured = await captureToApply(
            paymentIntent,
            (orderPayments.items ?? [])
              .filter((p) => p.status === "captured")
              .map((p) => ({ ...p, amount: Number(p.amount) })),
          );

          // A capture refunded at the gateway before any door confirmed it is closed as refunded by the reconcile job.
          if (captured && !(Number(captured.amount_refunded ?? 0) > 0)) {
            const orderNotes = razorpayNotesSchema.parse(rzpOrder.notes);
            const pipeline = routeCapturedPayment({
              orderId: paymentIntent,
              notes:
                Object.keys(orderNotes).length > 0
                  ? orderNotes
                  : razorpayNotesSchema.parse(captured.notes),
              amountPaise: captured.amount,
              refundedAtGatewayPaise: 0,
              currency: captured.currency,
              gatewayPaymentId: captured.id,
              method: captured.method,
              // The fetched payment carries only when it started, not when it was captured.
              captureTime: {
                kind: "payment_started",
                at: gatewayPaymentTime(captured.created_at),
              },
            });

            if (await settledBy(pipeline, deadline)) {
              // Re-read the whole graph: bookingState below reads the request
              // status and the occurrences the pipeline just flipped.
              const updated = await loadVerifyPayment(paymentIntent);
              if (updated) payment = updated;
            } else {
              // Past 18 s the poll answers PENDING and the same run finishes
              // after it; a later poll or the webhook finds it done or deferred.
              void scheduleAfter(
                () =>
                  pipeline.catch((error: unknown) => {
                    if (!isCaptureDeferred(error)) throw error;
                  }),
                "checkout.verify-sync-pipeline",
              );
            }
          }
        }
      } catch (syncError) {
        // Non-fatal: the webhook and the stuck-event sweeper remain the durable
        // path. Report so a systematically failing sync is visible rather than
        // silently leaving buyers on a spinner. A capture another door holds,
        // or whose capture time is unproven, is not a failure: the poll
        // answers PENDING.
        if (!isCaptureDeferred(syncError)) {
          Sentry.captureException(
            syncError instanceof Error
              ? syncError
              : new Error(String(syncError)),
            { tags: { subsystem: "payments" } },
          );
        }
        console.warn(
          "Failed to sync payment status from Razorpay:",
          paymentIntent,
          syncError,
        );
      }
    }

    // Check payment status
    if (payment.paymentStatus !== "SUCCEEDED") {
      return NextResponse.json(
        {
          error: "Payment not completed",
          status: payment.paymentStatus,
          message: getPaymentStatusMessage(payment.paymentStatus),
          ...(syncRetryAfter !== null ? { retryAfter: syncRetryAfter } : {}),
        },
        { status: 400 },
      );
    }

    // Get appointment type from appointment or metadata
    let appointmentType = "UNKNOWN";
    if (payment.appointment) {
      appointmentType = payment.appointment.appointmentType;
    }

    const derived = await deriveBookingState(
      payment,
      describeViewerZone({ userTimezone: session.user.timezone }).zone,
    );
    const nextSession = await buyerNextSession(
      payment,
      derived,
      session.user.id,
    );
    // A capture the pipeline gives back reads as that refund, whether or not the order names a booking.
    const markerRefund = autoRefundMoneyState(payment.description);
    // The amount is established once a refund row records what the gateway took; until then none is named.
    const refunded = markerRefund
      ? await prisma.refund.aggregate({
          where: {
            paymentId: payment.id,
            status: { in: ["PENDING", "SUCCEEDED"] },
          },
          _sum: { amountPaise: true },
        })
      : null;
    const refundAmount = Number(refunded?._sum.amountPaise ?? 0);
    const refundAnswer = markerRefund
      ? {
          moneyState:
            derived?.moneyState === "REFUNDED" ? "REFUNDED" : markerRefund,
          ...(payment.description?.includes(HOLD_RELEASED_NOTE)
            ? { refundReason: "HOLD_EXPIRED" as const }
            : {}),
          ...(refundAmount > 0 ? { refundAmount } : {}),
        }
      : null;

    const appointment = payment.appointment
      ? withPlanCurrency(payment.appointment)
      : null;

    // Return success response with appointment details
    return NextResponse.json(
      withAmountCurrency({
        paymentId: payment.id,
        paymentIntent: payment.paymentIntent,
        appointmentType,
        status: "SUCCEEDED",
        ...(derived ?? {}),
        ...(refundAnswer ?? {}),
        ...(nextSession
          ? {
              title: nextSession.title,
              startsAt: nextSession.startsAt.toISOString(),
              calendar: nextSession.calendar,
            }
          : {}),
        message: "Payment verified successfully",
        appointment: appointment
          ? {
              id: appointment.id,
              type: appointment.appointmentType,
              slots: appointment.occurrences,
              consultation: appointment.consultation,
              mentorship: appointment.mentorship,
              webinar: appointment.webinar,
              class: appointment.class,
            }
          : null,
        amountPaise: payment.amountPaise,
        currency: SETTLEMENT_CURRENCY,
        createdAt: payment.createdAt,
      }),
    );
  } catch (error) {
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "checkout" } },
    );
    console.error("Payment verification error:", error);
    // #1586 P1-J32 — a typed 500 so the success page keeps polling instead of
    // routing a possibly-charged buyer to the failure page.
    return NextResponse.json(
      { error: "Internal server error", errorType: "VERIFICATION_FAILED" },
      { status: 500 },
    );
  }
}

function getPaymentStatusMessage(status: string): string {
  switch (status) {
    case "PENDING":
      return "Payment is still being processed. Please wait a few moments and refresh the page.";
    case "FAILED":
      return "Payment failed. Please try again with a different payment method.";
    case "EXPIRED":
      return "Payment session expired. Please start a new checkout.";
    default:
      return "Payment status is unknown. Please contact support.";
  }
}
