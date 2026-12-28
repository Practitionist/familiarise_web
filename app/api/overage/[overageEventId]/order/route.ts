import * as Sentry from "@sentry/nextjs";
import { requireApiAuth } from "@/lib/auth-helpers";
import prisma from "@/lib/prisma";
import { NextRequest, NextResponse } from "next/server";
import {
  createRazorpayOrder,
  getRazorpayClient,
  withRazorpaySdkTimeout,
} from "@/lib/payments/core/razorpay";
import { GATEWAY_ORDER_MAX_MS } from "@/lib/payments/constants";
import { orderTimeoutAnswer } from "@/lib/payments/core/order-timeout-answer";
import { PaymentStatus } from "@prisma/client";
import { transitionOverage } from "@/lib/payments/billing/overage-transitions";
import {
  recarveOverageBase,
  restoredBaseWasRefunded,
} from "@/lib/payments/billing/overage-base-carve";
import { tombstonePriorIntent } from "@/lib/payments/operations/prior-intent-tombstone";
import {
  SETTLEMENT_CURRENCY,
  toSettlementCurrency,
} from "@/lib/payments/validation/currency-guards";

/**
 * #775 — resume-checkout for a CHARGE_MEMBER overage side-charge.
 *
 * POST /api/overage/[overageEventId]/order
 *
 * The over-cap booking already created a PENDING side-`Payment`
 * (`parentPaymentId` = booking) + this `OverageEvent`. This route mints the
 * gateway order for the marginal (kept OUT of the booking's Serializable TX)
 * and stamps its id onto the side-Payment's `paymentIntent`, so the gateway
 * webhook (`notes.type = "overage_member"`) can settle it. Only the member who
 * owes the charge may call it.
 */
export async function POST(
  _req: NextRequest,
  { params }: { params: Promise<{ overageEventId: string }> },
) {
  const authResult = await requireApiAuth();
  if (authResult.error) return authResult.error;
  const userId = authResult.session.user.id;
  const { overageEventId } = await params;

  const event = await prisma.overageEvent.findUnique({
    where: { id: overageEventId },
    select: {
      id: true,
      overageBehavior: true,
      chargeStatus: true,
      marginalPaise: true,
      payment: {
        select: {
          id: true,
          userId: true,
          paymentStatus: true,
          // Needed to reuse an already-minted order instead of stamping a second one.
          paymentIntent: true,
          gatewayPaymentId: true,
          amountPaise: true,
          originalAmountPaise: true,
          taxAmountPaise: true,
          gstRegime: true,
          paymentGateway: true,
        },
      },
    },
  });

  if (!event || event.overageBehavior !== "CHARGE_MEMBER" || !event.payment) {
    return NextResponse.json(
      { error: "Overage charge not found" },
      { status: 404 },
    );
  }
  if (event.payment.userId !== userId) {
    // Don't leak existence to a non-owner.
    return NextResponse.json(
      { error: "Overage charge not found" },
      { status: 404 },
    );
  }
  if (
    event.payment.paymentStatus === PaymentStatus.SUCCEEDED ||
    event.chargeStatus === "CHARGED"
  ) {
    return NextResponse.json(
      { error: "This overage has already been paid" },
      { status: 409 },
    );
  }
  if (event.chargeStatus === "REVERSED") {
    return NextResponse.json(
      { error: "This overage was reversed" },
      { status: 409 },
    );
  }
  if (event.marginalPaise <= 0) {
    return NextResponse.json({ error: "Nothing to pay" }, { status: 400 });
  }

  // Retry edge BEFORE minting the order: a FAILED charge had its basePaise
  // restored to the org's parent accrual (#812 §P0), so resuming must carve it
  // back out atomically with the FAILED→PENDING flip — otherwise the member's
  // payment double-collects with the org's invoice. If the parent was already
  // rolled onto an invoice while FAILED, the retry is refused (the org has
  // been billed for the base; collecting it from the member too is wrong), and
  // so is one whose booking's refunds have already used that base up.
  // No-op when already PENDING (still carved). If the mint below fails after
  // this commits, the event sits PENDING/recarved until the abandoned-sweep
  // re-FAILs it and restores — self-healing.
  const retryBlocked = await prisma
    .$transaction(async (tx) => {
      const moved = await transitionOverage(tx, { id: event.id }, "PENDING");
      if (moved === 0) return null;
      if (await restoredBaseWasRefunded(tx, { overageEventId: event.id })) {
        throw Object.assign(new Error("OVERAGE_RETRY_AFTER_REFUND"), {
          refusal:
            "You don’t need to pay this. Most of this booking was already refunded.",
        });
      }
      const recarve = await recarveOverageBase(tx, {
        overageEventId: event.id,
      });
      if (recarve === "invoiced") {
        throw Object.assign(new Error("OVERAGE_RETRY_AFTER_INVOICE"), {
          refusal:
            "This charge can no longer be paid — your organization has already been billed for it. Contact support if you believe this is wrong.",
        });
      }
      return null;
    })
    .catch((err) => {
      if (
        err instanceof Error &&
        "refusal" in err &&
        typeof err.refusal === "string"
      ) {
        return err.refusal;
      }
      Sentry.captureException(
        err instanceof Error ? err : new Error(String(err)),
        { tags: { subsystem: "overage" } },
      );
      throw err;
    });
  if (retryBlocked) {
    return NextResponse.json({ error: retryBlocked }, { status: 409 });
  }

  // Reuse an order already minted for this charge instead of creating a second
  // one. Every call used to mint a fresh Razorpay order and overwrite
  // `payment.paymentIntent` with it, so two clicks (or a refresh of a slow
  // page) left two live orders and only the newer one stamped. Pay the older
  // one and `handleOverageMemberSuccess` — which routes on the stamped order id
  // — finds nothing, and the member's money strands with no appointment and no
  // journal entry.
  //
  // Same reuse posture as the invoice-pay route's `providerPaymentOrderId`. If
  // the stored order has already been paid we fall through and mint a new one,
  // because the webhook for the paid order owns that outcome.
  const existingOrderId = event.payment.paymentIntent;
  const razorpayClient = getRazorpayClient();
  if (razorpayClient && existingOrderId?.startsWith("order_")) {
    try {
      const existingOrder = await withRazorpaySdkTimeout(
        "orders.fetch",
        () => razorpayClient.orders.fetch(existingOrderId),
        GATEWAY_ORDER_MAX_MS,
      );
      // An order in any other currency throws, so it is neither reused nor replaced.
      const currency = toSettlementCurrency(existingOrder.currency);
      const amountMatches =
        Number(existingOrder.amount) === event.marginalPaise;

      if (existingOrder.status === "created" && amountMatches) {
        console.log(
          `[overage/order] reusing existing Razorpay order ${existingOrderId} for overage ${event.id}`,
        );
        // Same response shape as the mint path below — the client needs
        // `keyId` to open the Razorpay modal.
        return NextResponse.json({
          orderId: existingOrder.id,
          amount: Number(existingOrder.amount),
          currency,
          keyId: process.env.RAZORPAY_KEY_ID ?? null,
        });
      }

      // `attempted` or `paid` means a payment is in flight or already made
      // against THIS order. Minting a replacement and re-stamping
      // `paymentIntent` would orphan it: handleOverageMemberSuccess resolves by
      // the stamped order id, so the capture webhook for the old order would
      // find nothing, settle nothing, and page nobody — and the
      // abandoned-overage sweep would later restore the base carve, billing the
      // org for what the member already paid. Refuse instead.
      if (existingOrder.status !== "created") {
        return NextResponse.json(
          {
            error:
              "A payment for this charge is already in progress. Give it a moment and refresh — if it stays stuck, contact support.",
            code: "OVERAGE_PAYMENT_IN_PROGRESS",
          },
          { status: 409 },
        );
      }
      // Falls through to mint only when the order exists, is unpaid, and its
      // amount no longer matches (the charge was recalculated).
    } catch (fetchErr) {
      const statusCode =
        typeof fetchErr === "object" &&
        fetchErr !== null &&
        "statusCode" in fetchErr &&
        typeof fetchErr.statusCode === "number"
          ? fetchErr.statusCode
          : undefined;
      if (statusCode !== 404) {
        console.warn(
          `[overage/order] uncertain fetch failure for order ${existingOrderId}; refusing replacement mint`,
          fetchErr,
        );
        return NextResponse.json(
          {
            error:
              "Temporary gateway check failure while verifying existing charge. Please retry in a few seconds.",
            code: "GATEWAY_CHECK_UNAVAILABLE",
          },
          { status: 503 },
        );
      }
      console.warn(
        `[overage/order] stored order ${existingOrderId} not found at gateway (404); minting replacement`,
      );
    }
  }

  let order: Awaited<ReturnType<typeof createRazorpayOrder>>;
  try {
    order = await createRazorpayOrder({
      amount: event.marginalPaise,
      currency: SETTLEMENT_CURRENCY,
      paymentGateway: "RAZORPAY",
      metadata: {
        // appointmentId/appointmentType are required by the shared order-metadata
        // type but unused on this path — the webhook routes on `type` before any
        // appointment-metadata validation.
        appointmentId: "",
        appointmentType: "",
        type: "overage_member",
        overageEventId: event.id,
        sidePaymentId: event.payment.id,
      },
    });
  } catch (mintError) {
    // Nothing is stamped yet: the charge keeps its stored order, so a retry starts from the same place.
    const timedOut = orderTimeoutAnswer(mintError);
    if (timedOut) return timedOut;
    throw mintError;
  }

  // Re-point the side-Payment to the new order (FAILED resets to PENDING) by CAS on its prior
  // gateway ids and "not settled"; the tombstone takes those unique ids, so the live row drops them.
  const sidePayment = event.payment;
  const stamped = await prisma.$transaction(async (tx) => {
    const cas = await tx.payment.updateMany({
      where: {
        id: sidePayment.id,
        paymentIntent: sidePayment.paymentIntent,
        gatewayPaymentId: sidePayment.gatewayPaymentId,
        paymentStatus: { not: PaymentStatus.SUCCEEDED },
      },
      data: {
        paymentIntent: order.id,
        paymentStatus: PaymentStatus.PENDING,
        gatewayPaymentId: null,
      },
    });
    if (cas.count !== 1) return false;
    if (sidePayment.paymentIntent.startsWith("order_")) {
      await tombstonePriorIntent(tx, sidePayment, "overage charge re-minted");
      await tx.paymentLeg.create({
        data: {
          paymentId: sidePayment.id,
          source: "CARD",
          amountPaise: sidePayment.amountPaise,
          sourceRef: order.id,
        },
      });
    }
    return true;
  });

  if (!stamped) {
    const current = await prisma.payment.findUnique({
      where: { id: sidePayment.id },
      select: { paymentStatus: true },
    });
    return NextResponse.json(
      current?.paymentStatus === PaymentStatus.SUCCEEDED
        ? { error: "This overage has already been paid" }
        : {
            error:
              "This charge changed while we were preparing it. Please retry.",
            code: "OVERAGE_ORDER_RACED",
          },
      { status: 409 },
    );
  }

  return NextResponse.json({
    orderId: order.id,
    amount: order.amount,
    currency: order.currency,
    keyId: process.env.RAZORPAY_KEY_ID ?? null,
  });
}
