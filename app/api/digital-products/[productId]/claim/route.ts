/**
 * POST /api/digital-products/[productId]/claim — take a free product. The
 * claim is a SUCCEEDED purchase of 0 paise with no order, Payment, invoice or
 * earnings; the partial unique on (productId, buyerId) refuses a second one.
 * Under its row lock a product with nothing deliverable is refused with 409, and
 * one no longer published, free or (ORG_ONLY) open to the claimer is refused too.
 */
import { NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import prisma from "@/lib/prisma";
import { requireApiAuth } from "@/lib/auth-helpers";
import { refuseBackofficeBuyer } from "@/lib/auth/backoffice-buyer";
import { applyRateLimit, checkoutLimiter } from "@/lib/rate-limit";
import { EMAIL_BUDGET_MS } from "@/lib/email/config";
import {
  flushDigitalProductReceipt,
  prepareDigitalProductReceipt,
  stageDigitalProductReceipt,
} from "@/lib/digital-products/purchase-email";
import { ownProductNotice } from "@/lib/digital-products/constants";
import {
  checkProductForSale,
  recheckFreeClaimTx,
  SALE_REFUSAL_STATUS,
} from "@/lib/digital-products/sale";
import { lockDeliverableDigitalProduct } from "@/lib/digital-products/product-lock";
import {
  BookingLockUnavailableError,
  DigitalProductPurchaseInProgressError,
  lockDigitalProductPurchase,
} from "@/utils/appointmentlock";
import { reportSentryError } from "@/lib/observability/report";
import { newId } from "@/lib/ids/new-id";

type RouteParams = { params: Promise<{ productId: string }> };

const alreadyOwned = () =>
  NextResponse.json(
    { error: "You already own this product", code: "ALREADY_ENTITLED" },
    { status: 400 },
  );

export async function POST(_request: Request, { params }: RouteParams) {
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
              ? ownProductNotice(true)
              : "This product is not available",
          code: sale.code,
        },
        { status: SALE_REFUSAL_STATUS[sale.code] },
      );
    }
    if (sale.product.pricePaise !== 0) {
      return NextResponse.json(
        { error: "This product is paid; buy it instead", code: "PAID_PRODUCT" },
        { status: 409 },
      );
    }

    const purchaseId = newId();
    const receipt = await prepareDigitalProductReceipt({
      purchaseId,
      buyerId,
      productId,
      amountPaise: 0,
    });
    const claimed = await lockDigitalProductPurchase(productId, buyerId, () =>
      prisma.$transaction(async (tx) => {
        // Product lock before the purchase row: a racing last-file removal, takedown or seller change is seen here.
        const deliverable = await lockDeliverableDigitalProduct(tx, productId);
        if (deliverable !== "DELIVERABLE") return deliverable;
        // A price edit or archive that won the lock is seen here; an ORG_ONLY claimer's membership row is held to commit.
        const open = await recheckFreeClaimTx(tx, productId, buyerId);
        if (open !== "OPEN") return open;
        const owned = await tx.digitalProductPurchase.findFirst({
          where: { productId, buyerId, status: "SUCCEEDED" },
          select: { id: true },
        });
        if (owned) return null;
        await tx.digitalProductPurchase.create({
          data: {
            id: purchaseId,
            productId,
            buyerId,
            amountPaise: 0,
            status: "SUCCEEDED",
          },
          select: { id: true },
        });
        // The receipt obligation commits with the claim.
        return stageDigitalProductReceipt(tx, receipt);
      }),
    );
    if (!claimed) return alreadyOwned();
    if (claimed === "NOT_SELLING" || claimed === "NOT_FOR_SALE") {
      return NextResponse.json(
        { error: "This product is not available", code: "NOT_FOR_SALE" },
        { status: SALE_REFUSAL_STATUS.NOT_FOR_SALE },
      );
    }
    if (claimed === "ORG_MEMBERSHIP_REQUIRED") {
      return NextResponse.json(
        { error: "This product is not available", code: claimed },
        { status: SALE_REFUSAL_STATUS.ORG_MEMBERSHIP_REQUIRED },
      );
    }
    if (claimed === "PRICE_CHANGED") {
      return NextResponse.json(
        {
          error:
            "The price of this product just changed. Reload the page to see the new price.",
          code: "PRICE_CHANGED",
        },
        { status: 409 },
      );
    }
    if (claimed === "NO_DELIVERABLE") {
      return NextResponse.json(
        {
          error: "This product has no file to deliver",
          code: "NO_DELIVERABLE",
        },
        { status: 409 },
      );
    }
    await flushDigitalProductReceipt(claimed, EMAIL_BUDGET_MS.REQUEST);
    return NextResponse.json({ data: { purchaseId } }, { status: 201 });
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      return alreadyOwned();
    }
    if (
      error instanceof DigitalProductPurchaseInProgressError ||
      error instanceof BookingLockUnavailableError
    ) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.httpStatus },
      );
    }
    reportSentryError(error, {
      subsystem: "payments",
      op: "digital-product.claim",
      expected: false,
    });
    return NextResponse.json(
      { error: "Failed to claim product" },
      { status: 500 },
    );
  }
}
