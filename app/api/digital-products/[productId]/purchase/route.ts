/**
 * POST /api/digital-products/[productId]/purchase — mint (or resume) the
 * Razorpay order for one paid digital product. The capture settles it through
 * handleDigitalProductPurchaseSuccess, idempotent per gatewayOrderId.
 */
import { refusalJson } from "@/lib/errors/refusal-json";
import { NextResponse, type NextRequest } from "next/server";
import type { z } from "zod";
import prisma from "@/lib/prisma";
import { requireApiAuth } from "@/lib/auth-helpers";
import { refuseBackofficeBuyer } from "@/lib/auth/backoffice-buyer";
import { applyRateLimit, checkoutLimiter } from "@/lib/rate-limit";
import {
  cancelRazorpayOrder,
  createRazorpayOrder,
} from "@/lib/payments/core/razorpay";
import { orderTimeoutAnswer } from "@/lib/payments/core/order-timeout-answer";
import { savedCardCustomerId } from "@/lib/payments/core/saved-card-customer";
import { deriveDigitalProductCharge } from "@/lib/payments/pricing/digital-product-price";
import type { digitalProductChargeNotesSchema } from "@/lib/payments/webhooks/digital-product-purchase";
import { ownProductNotice } from "@/lib/digital-products/constants";
import {
  checkProductForSale,
  SALE_REFUSAL_STATUS,
} from "@/lib/digital-products/sale";
import {
  BookingLockUnavailableError,
  DigitalProductPurchaseInProgressError,
  lockDigitalProductPurchase,
} from "@/utils/appointmentlock";
import { reportSentryError } from "@/lib/observability/report";
import { parseRequestBody } from "@/lib/api/parse";
import { purchaseDigitalProductSchema } from "@/schemas/digital-products";
import {
  EXPERT_VIA_COOKIE,
  parseViaToken,
} from "@/lib/referrals/attribution-token-shape";
import { resolveExpertSource } from "@/lib/referrals/attribution";
import { formatCurrencyAmount } from "@/utils/formatting";

type RouteParams = { params: Promise<{ productId: string }> };

export async function POST(request: NextRequest, { params }: RouteParams) {
  try {
    const auth = await requireApiAuth({ onboarded: true });
    if (auth.error) return auth.error;
    const operator = refuseBackofficeBuyer(auth.session.user.role, "product");
    if (operator) return operator;
    const buyerId = auth.session.user.id;
    const limited = await applyRateLimit(checkoutLimiter, buyerId);
    if (limited) return limited;

    const { productId } = await params;
    const sale = await checkProductForSale(productId, auth.session.user);
    if (!sale.ok) {
      return NextResponse.json(
        {
          error:
            sale.code === "OWN_PRODUCT"
              ? ownProductNotice(false)
              : "This product is not available to buy",
          code: sale.code,
        },
        { status: SALE_REFUSAL_STATUS[sale.code] },
      );
    }
    if (sale.product.pricePaise <= 0) {
      return NextResponse.json(
        {
          error: "This product is free; claim it instead",
          code: "FREE_PRODUCT",
        },
        { status: 409 },
      );
    }
    const acknowledged = parseRequestBody(
      purchaseDigitalProductSchema,
      await request.json().catch(() => null),
      "Tick the box to confirm the refund window ends when you first play or download a file.",
      { code: "REFUND_ACK_REQUIRED" },
    );
    if (acknowledged.error) return acknowledged.error;
    // The buyer's acknowledgement is stored on the purchase this request creates; a resumed order keeps its own.
    const acknowledgedAt = new Date();

    // Resolved before the lock so a slow Customer call holds nothing.
    const sellerProfileId = sale.product.expertProfileId;
    const [customerId, derived, attributionSource] = await Promise.all([
      savedCardCustomerId(buyerId),
      deriveDigitalProductCharge(sale.product.pricePaise),
      // An expert's product takes the own-link fee for a buyer the expert brought; an organisation's keeps its rate card.
      sellerProfileId
        ? resolveExpertSource(prisma, {
            buyerUserId: buyerId,
            expertProfileId: sellerProfileId,
            viaToken: parseViaToken(
              request.cookies.get(EXPERT_VIA_COOKIE)?.value,
            ),
          }).then((source) => source ?? "MARKETPLACE")
        : null,
    ]);

    // The page showed our own whole-paise quote, so even one paisa more is a new price.
    const { shownTotalPaise } = acknowledged.data;
    if (shownTotalPaise !== undefined && derived.amount > shownTotalPaise) {
      return NextResponse.json(
        {
          error: `The price is now ${formatCurrencyAmount(derived.amount, "INR")}. You have not been charged.`,
          code: "PRICE_CHANGED",
        },
        { status: 409 },
      );
    }

    // Read, mint and create under one lock so a second caller resumes, never re-mints.
    const outcome = await lockDigitalProductPurchase(
      productId,
      buyerId,
      async () => {
        const [owned, pending] = await Promise.all([
          prisma.digitalProductPurchase.findFirst({
            where: { productId, buyerId, status: "SUCCEEDED" },
            select: { id: true },
          }),
          prisma.digitalProductPurchase.findFirst({
            where: { productId, buyerId, status: "PENDING" },
            orderBy: { createdAt: "desc" },
            select: { id: true, gatewayOrderId: true, amountPaise: true },
          }),
        ]);
        if (owned) return { kind: "owned" as const };
        if (
          pending?.gatewayOrderId &&
          Number(pending.amountPaise) === derived.amount
        ) {
          return {
            kind: "resumed" as const,
            purchaseId: pending.id,
            orderId: pending.gatewayOrderId,
            amount: pending.amountPaise,
            currency: "INR",
          };
        }
        if (pending?.gatewayOrderId) {
          // The price moved since this order was minted: retire it; a later capture on it is refunded, never granted.
          const superseded = await prisma.digitalProductPurchase.updateMany({
            where: { id: pending.id, status: "PENDING" },
            data: { status: "FAILED" },
          });
          if (
            superseded.count === 0 &&
            (await prisma.digitalProductPurchase.findFirst({
              where: { productId, buyerId, status: "SUCCEEDED" },
              select: { id: true },
            }))
          ) {
            return { kind: "owned" as const };
          }
        }

        // The capture handler splits the charge from these; they sum to `amount`.
        const metadata: z.input<typeof digitalProductChargeNotesSchema> = {
          type: "digital_product_purchase",
          productId,
          userId: buyerId,
          originalAmountPaise: String(derived.originalAmount),
          taxAmountPaise: String(derived.taxAmount),
          gstRegime: derived.gstRegime,
        };
        const order = await createRazorpayOrder({
          amount: derived.amount,
          currency: "INR",
          paymentGateway: "RAZORPAY",
          metadata,
          customerId,
        });

        try {
          const purchase = await prisma.$transaction(async (tx) => {
            // A same-value write that matches only while the product is for sale at the charged
            // price; it locks the row that archive, take-down, delete and price edits write.
            const forSale = await tx.digitalProduct.updateMany({
              where: {
                id: productId,
                status: "PUBLISHED",
                takenDownAt: null,
                pricePaise: sale.product.pricePaise,
              },
              data: { status: "PUBLISHED" },
            });
            if (forSale.count === 0) {
              const listed = await tx.digitalProduct.findFirst({
                where: {
                  id: productId,
                  status: "PUBLISHED",
                  takenDownAt: null,
                },
                select: { id: true },
              });
              return listed ? ("price_changed" as const) : null;
            }
            return tx.digitalProductPurchase.create({
              data: {
                productId,
                buyerId,
                gatewayOrderId: order.id,
                amountPaise: derived.amount,
                status: "PENDING",
                refundWindowAcknowledgedAt: acknowledgedAt,
                attributionSource,
              },
              select: { id: true },
            });
          });
          if (purchase === null || purchase === "price_changed") {
            await cancelRazorpayOrder(order.id).catch((cancelError: unknown) =>
              console.error("Failed to cancel stranded order:", cancelError),
            );
            return {
              kind: purchase ?? ("not_for_sale" as const),
            };
          }
          return {
            kind: "minted" as const,
            purchaseId: purchase.id,
            orderId: order.id,
            amount: order.amount,
            currency: order.currency,
            ...(order.customerId ? { customerId: order.customerId } : {}),
          };
        } catch (rowError) {
          // A payable order must not outlive its row.
          console.error(
            "Failed to persist digital product purchase:",
            rowError,
          );
          await cancelRazorpayOrder(order.id).catch((cancelError: unknown) =>
            console.error("Failed to cancel stranded order:", cancelError),
          );
          throw rowError;
        }
      },
    );

    if (outcome.kind === "not_for_sale") {
      return NextResponse.json(
        { error: "This product is not available to buy", code: "NOT_FOR_SALE" },
        { status: SALE_REFUSAL_STATUS.NOT_FOR_SALE },
      );
    }
    if (outcome.kind === "price_changed") {
      return NextResponse.json(
        {
          error:
            "The price of this product just changed. You have not been charged. Check the new price and press Buy again.",
          code: "PRICE_CHANGED",
        },
        { status: 409 },
      );
    }
    if (outcome.kind === "owned") {
      return NextResponse.json(
        { error: "You already own this product", code: "ALREADY_ENTITLED" },
        { status: 400 },
      );
    }
    const { kind, ...data } = outcome;
    return NextResponse.json(
      { data },
      { status: kind === "minted" ? 201 : 200 },
    );
  } catch (error) {
    if (
      error instanceof DigitalProductPurchaseInProgressError ||
      error instanceof BookingLockUnavailableError
    ) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.httpStatus },
      );
    }
    const timedOut = orderTimeoutAnswer(error);
    if (timedOut) return timedOut;
    // A set but unusable PLATFORM_GSTIN refuses pricing with a typed 503.
    const refused = refusalJson(error);
    if (refused) return refused;
    reportSentryError(error, {
      subsystem: "payments",
      op: "digital-product.purchase",
      expected: false,
    });
    return NextResponse.json(
      { error: "Failed to start purchase" },
      { status: 500 },
    );
  }
}
