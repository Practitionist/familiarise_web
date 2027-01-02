/**
 * Digital product sale settlement.
 *
 * A capture settles its DigitalProductPurchase (PENDING, or FAILED on a late
 * retry of the same order at the price still on sale) to SUCCEEDED with the Payment, CARD leg, earnings,
 * BOOKING journal and staged receipt email in one transaction, under the product
 * row lock. A capture that cannot fulfil a purchase is staged under the
 * auto-refund marker and refunded after commit.
 */
import { z } from "zod";
import type {
  DigitalProductPurchaseStatus,
  DigitalProductStatus,
  OrgPlanVisibility,
  PaymentAttributionSource,
  Prisma,
} from "@prisma/client";
import * as Sentry from "@sentry/nextjs";
import {
  captureStamp,
  type CaptureTimeEvidence,
} from "@/lib/payments/webhooks/capture-time";
import prisma, { type Tx } from "@/lib/prisma";
import {
  createEarningsFromPayment,
  type CreateEarningsParams,
} from "@/lib/payments/payouts/earnings-service";
import { mintConsumerInvoiceBestEffort } from "@/lib/payments/billing/consumer-invoice";
import { EMAIL_BUDGET_MS } from "@/lib/email/config";
import {
  flushDigitalProductReceipt,
  prepareDigitalProductReceipt,
  stageDigitalProductReceipt,
  type DigitalProductReceipt,
} from "@/lib/digital-products/purchase-email";
import type { StagedRecipientEmail } from "@/lib/email/send-to-recipients";
import { lockDeliverableDigitalProduct } from "@/lib/digital-products/product-lock";
import { recordExpertCustomerRelationship } from "@/lib/referrals/capture";
import { DIGITAL_PRODUCT_SALE_PREFIX } from "@/lib/payments/webhooks/auto-refund-marker";
import { CONSUMER_TAX_COUNTRY } from "@/lib/payments/tax/tax-engine";
import { gatewayPaymentMethod } from "@/lib/payments/webhooks/gateway-instrument";
import {
  AUTO_REFUND_MARKERS,
  cardLeg,
  gstRegimeNote,
  paiseNote,
  refundStagedCapture,
  resolveStandaloneCharge,
  settleOrderPayment,
  stageCaptureRefund,
  type CaptureOutcome,
  type StageRefundInput,
  type StandaloneCharge,
} from "@/lib/payments/webhooks/standalone-sale-capture";
import { gatewayCurrencyCode } from "@/lib/payments/validation/currency-guards";
import {
  parkUnappliedCapture,
  type ParkedCaptureOutcome,
} from "@/lib/payments/webhooks/unapplied-capture";
import { isId } from "@/schemas/common/id";

const RAIL = "digital-product-purchase";
const NOT_GRANTED = "Digital product NOT granted.";

/** The notes a digital product order is minted with; the capture reads them back. */
export const digitalProductChargeNotesSchema = z.object({
  type: z.literal("digital_product_purchase"),
  productId: z.string().min(1),
  userId: z.string().min(1),
  originalAmountPaise: paiseNote,
  taxAmountPaise: paiseNote,
  gstRegime: gstRegimeNote,
});
const buyerNoteSchema = digitalProductChargeNotesSchema.pick({ userId: true });

const PURCHASE_SELECT = {
  id: true,
  createdAt: true,
  productId: true,
  buyerId: true,
  amountPaise: true,
  status: true,
  gatewayPaymentId: true,
  attributionSource: true,
  product: {
    select: {
      id: true,
      expertProfileId: true,
      organizationId: true,
      visibility: true,
      status: true,
      takenDownAt: true,
    },
  },
} as const satisfies Prisma.DigitalProductPurchaseSelect;

interface SettlingPurchase {
  id: string;
  createdAt: Date;
  productId: string;
  buyerId: string;
  amountPaise: number;
  status: DigitalProductPurchaseStatus;
  gatewayPaymentId: string | null;
  attributionSource: PaymentAttributionSource | null;
  product: {
    id: string;
    expertProfileId: string | null;
    organizationId: string | null;
    visibility: OrgPlanVisibility;
    status: DigitalProductStatus;
    takenDownAt: Date | null;
  };
}

type SaleOwner =
  | { kind: "expert"; expertProfileId: string }
  | { kind: "organization"; organizationId: string };

function saleOwnerOf(product: SettlingPurchase["product"]): SaleOwner | null {
  if (product.expertProfileId) {
    return {
      kind: "expert",
      expertProfileId: product.expertProfileId,
    };
  }
  return product.organizationId
    ? { kind: "organization", organizationId: product.organizationId }
    : null;
}

/** Earnings creation returned without writing anything for this sale. */
export class UnbookedProductSaleError extends Error {
  constructor(readonly paymentId: string) {
    super(`digital product sale ${paymentId} wrote no earnings or journal`);
    this.name = "UnbookedProductSaleError";
  }
}

/**
 * An earnings row, or the BOOKING journal alone when the whole price is the platform fee.
 * Sequential, never Promise.all on tx: one connection serves the transaction.
 */
async function saleIsBooked(tx: Tx, paymentId: string): Promise<boolean> {
  const expertRow = await tx.expertEarnings.findFirst({
    where: { paymentId },
    select: { id: true },
  });
  if (expertRow) return true;
  const orgRow = await tx.organizationEarnings.findFirst({
    where: { paymentId },
    select: { id: true },
  });
  if (orgRow) return true;
  const journal = await tx.ledgerTransaction.findUnique({
    where: { idempotencyKey: `booking:${paymentId}` },
    select: { id: true },
  });
  return journal !== null;
}

function stageRefund(tx: Tx, input: StageRefundInput) {
  return stageCaptureRefund(tx, input, NOT_GRANTED);
}

/** Refund a capture whose purchase row is gone to the buyer the order notes name. */
async function refundOrphanCapture(
  tx: Tx,
  input: {
    orderId: string;
    gatewayPaymentId: string | undefined;
    captureTime: CaptureTimeEvidence | undefined;
    notes: Record<string, string> | undefined;
    capturedPaise: number | undefined;
    method: string | undefined;
  },
): Promise<CaptureOutcome | null> {
  const { orderId, capturedPaise } = input;
  const buyer = buyerNoteSchema.safeParse(input.notes ?? {});
  if (
    !buyer.success ||
    !isId(buyer.data.userId) ||
    capturedPaise === undefined ||
    !Number.isSafeInteger(capturedPaise) ||
    capturedPaise <= 0
  ) {
    return null;
  }
  const buyerRow = await tx.user.findUnique({
    where: { id: buyer.data.userId },
    select: { id: true },
  });
  if (!buyerRow) return null;
  return stageRefund(tx, {
    paymentIntent: orderId,
    buyerId: buyerRow.id,
    chargedPaise: capturedPaise,
    charge: resolveStandaloneCharge(RAIL, orderId, capturedPaise, input.notes),
    organizationId: null,
    gatewayPaymentId: input.gatewayPaymentId,
    // No row dates the order; the whole capture goes back to the buyer.
    capturedAt: input.captureTime?.at ?? new Date(),
    method: input.method,
    reason: `capture on digital product order ${orderId}; its purchase no longer exists`,
  });
}

/** A capture on a settled order is a second payment unless it is the settling one redelivered. */
async function isDuplicateCapture(
  tx: Tx,
  input: {
    purchaseId: string;
    settledBy: string | null;
    orderId: string;
    gatewayPaymentId: string;
  },
): Promise<boolean> {
  const { purchaseId, orderId, gatewayPaymentId } = input;
  let settledBy = input.settledBy;
  if (!settledBy) {
    const stamped = await tx.digitalProductPurchase.updateMany({
      where: { id: purchaseId, gatewayPaymentId: null },
      data: { gatewayPaymentId },
    });
    if (stamped.count === 1) {
      await tx.payment.updateMany({
        where: { paymentIntent: orderId, gatewayPaymentId: null },
        data: { gatewayPaymentId },
      });
      return false;
    }
    const current = await tx.digitalProductPurchase.findUnique({
      where: { id: purchaseId },
      select: { gatewayPaymentId: true },
    });
    settledBy = current?.gatewayPaymentId ?? null;
  }
  return settledBy !== gatewayPaymentId;
}

/** Why a capture on an unsettled order must be refunded instead of granted, or null. */
function rejectionFor(input: {
  purchase: SettlingPurchase;
  orderPayment: { description: string | null } | null;
  orderId: string;
  gatewayPaymentId?: string;
}): { paymentIntent: string; reason: string } | null {
  const { purchase, orderId } = input;
  if (
    AUTO_REFUND_MARKERS.some((prefix) =>
      input.orderPayment?.description?.startsWith(prefix),
    )
  ) {
    return {
      paymentIntent: input.gatewayPaymentId ?? orderId,
      reason: `late capture on digital product order ${orderId}`,
    };
  }
  if (purchase.product.takenDownAt) {
    return {
      paymentIntent: orderId,
      reason: `capture on digital product order ${orderId}; the product was taken down`,
    };
  }
  if (purchase.status === "FAILED" && purchase.product.status !== "PUBLISHED") {
    return {
      paymentIntent: orderId,
      reason: `late capture on digital product order ${orderId}; the product is no longer for sale`,
    };
  }
  return null;
}

/** Settle a claimed purchase: its Payment, CARD leg, purchase link and earnings. */
async function settleProductSale(
  tx: Tx,
  input: {
    purchase: SettlingPurchase;
    owner: SaleOwner;
    orderPayment: Omit<CreateEarningsParams["payment"], "appointment"> | null;
    orderId: string;
    gatewayPaymentId: string | undefined;
    capturedAt: Date;
    method: string | undefined;
    chargedPaise: number;
    charge: StandaloneCharge;
  },
): Promise<CaptureOutcome> {
  const { purchase, orderPayment, orderId, gatewayPaymentId, chargedPaise } =
    input;
  const paymentMethod = gatewayPaymentMethod(input.method);
  const { charge } = input;
  const product = purchase.product;
  const description = `${DIGITAL_PRODUCT_SALE_PREFIX} product ${product.id}`;
  // The source the order was minted under picks the fee rate; a row without one stamps nothing.
  const attribution = purchase.attributionSource
    ? { attributionSource: purchase.attributionSource }
    : {};
  let payment: CreateEarningsParams["payment"];
  if (orderPayment) {
    const updatedLegs = await tx.paymentLeg.updateMany({
      where: { paymentId: orderPayment.id, source: "CARD" },
      data: { amountPaise: chargedPaise },
    });
    if (updatedLegs.count === 0) {
      await tx.paymentLeg.create({
        data: {
          paymentId: orderPayment.id,
          source: "CARD",
          amountPaise: chargedPaise,
          sourceRef: orderId,
        },
      });
    }
    payment = await settleOrderPayment(tx, orderPayment, {
      amountPaise: chargedPaise,
      originalAmountPaise: charge.originalAmount,
      taxAmountPaise: charge.taxAmount,
      gstRegime: charge.gstRegime,
      buyerCountry: CONSUMER_TAX_COUNTRY,
      ...attribution,
      paymentMethod,
      capturedAt: input.capturedAt,
      description,
      ...(gatewayPaymentId ? { gatewayPaymentId } : {}),
    });
  } else {
    payment = await tx.payment.create({
      data: {
        userId: purchase.buyerId,
        appointmentId: null,
        amountPaise: chargedPaise,
        originalAmountPaise: charge.originalAmount,
        taxAmountPaise: charge.taxAmount,
        gstRegime: charge.gstRegime,
        buyerCountry: CONSUMER_TAX_COUNTRY,
        ...attribution,
        paymentMethod,
        paymentIntent: orderId,
        paymentGateway: "RAZORPAY",
        paymentStatus: "SUCCEEDED",
        capturedAt: input.capturedAt,
        description,
        organizationId:
          product.visibility === "PUBLIC" ? null : product.organizationId,
        legs: cardLeg(chargedPaise, orderId),
        ...(gatewayPaymentId ? { gatewayPaymentId } : {}),
      },
    });
  }
  await tx.digitalProductPurchase.updateMany({
    where: { id: purchase.id, paymentId: null },
    data: { paymentId: payment.id },
  });

  const { owner } = input;
  await createEarningsFromPayment({
    payment: {
      ...payment,
      appointment: {
        expertProfile:
          owner.kind === "expert" ? { id: owner.expertProfileId } : null,
        organizationId:
          owner.kind === "organization" ? owner.organizationId : null,
        webinar: null,
        class: null,
      },
    },
    appointmentType: "DIGITAL_PRODUCT",
    // A product has no plan and so no team; the time is its capture.
    teamAt: payment.capturedAt ?? payment.createdAt,
    tx,
  });
  // A sale commits only with its earnings or booking journal; otherwise it rolls back and the webhook retries.
  if (!(await saleIsBooked(tx, payment.id))) {
    throw new UnbookedProductSaleError(payment.id);
  }
  if (owner.kind === "expert") {
    await recordExpertCustomerRelationship(tx, {
      expertProfileId: owner.expertProfileId,
      buyerUserId: purchase.buyerId,
      source: purchase.attributionSource ?? "MARKETPLACE",
      firstPaymentId: payment.id,
    });
  }
  return { kind: "settled", paymentId: payment.id };
}

/** A capture whose purchase is gone goes back to the buyer its notes name; with nobody to name, a person finds them. */
async function settleWithoutPurchase(
  tx: Tx,
  input: Parameters<typeof refundOrphanCapture>[1] & {
    currency: string | undefined;
  },
): Promise<
  CaptureOutcome | { kind: "parked"; outcome: ParkedCaptureOutcome } | null
> {
  const { orderId, gatewayPaymentId, capturedPaise, currency } = input;
  Sentry.captureMessage(`[${RAIL}] captured order without row: ${orderId}`, {
    level: "error",
    tags: { subsystem: "payments" },
  });
  const back = await refundOrphanCapture(tx, input);
  if (back || !gatewayPaymentId || capturedPaise === undefined) return back;
  // An overlapping delivery recorded this capture first, and its refund has it.
  const recorded = await tx.payment.findFirst({
    where: { OR: [{ paymentIntent: orderId }, { gatewayPaymentId }] },
    select: { id: true },
  });
  if (recorded) return null;
  return {
    kind: "parked",
    outcome: await parkUnappliedCapture(tx, {
      gatewayPaymentId,
      orderId,
      amount: capturedPaise,
      currency: gatewayCurrencyCode(currency),
      order: null,
    }),
  };
}

async function settleCapture(
  tx: Tx,
  orderId: string,
  gatewayPaymentId: string | undefined,
  notes: Record<string, string> | undefined,
  capturedPaise: number | undefined,
  method: string | undefined,
  captureTime: CaptureTimeEvidence | undefined,
  currency: string | undefined,
): Promise<
  CaptureOutcome | { kind: "parked"; outcome: ParkedCaptureOutcome } | null
> {
  const purchase: SettlingPurchase | null =
    await tx.digitalProductPurchase.findUnique({
      where: { gatewayOrderId: orderId },
      select: PURCHASE_SELECT,
    });
  if (!purchase) {
    return settleWithoutPurchase(tx, {
      orderId,
      gatewayPaymentId,
      captureTime,
      notes,
      capturedPaise,
      method,
      currency,
    });
  }

  // Settle only on gateway truth; without a captured amount stay PENDING.
  if (capturedPaise === undefined) return null;
  const chargedPaise = capturedPaise;
  if (!Number.isSafeInteger(chargedPaise) || chargedPaise <= 0) {
    throw new Error(`[${RAIL}] invalid charged amount for order ${orderId}`);
  }
  const charge = resolveStandaloneCharge(RAIL, orderId, chargedPaise, notes);
  const stampCapture = () =>
    captureStamp(tx, {
      evidence: captureTime,
      orderId,
      gatewayPaymentId,
      payable: purchase,
    });
  const refundCapture = async (paymentIntent: string, reason: string) =>
    stageRefund(tx, {
      paymentIntent,
      buyerId: purchase.buyerId,
      chargedPaise,
      charge,
      organizationId: null,
      gatewayPaymentId,
      capturedAt: await stampCapture(),
      method,
      reason,
    });
  if (chargedPaise !== purchase.amountPaise) {
    return refundCapture(
      orderId,
      `capture amount ${chargedPaise}p != expected ${purchase.amountPaise}p`,
    );
  }

  if (purchase.status === "SUCCEEDED" || purchase.status === "REFUNDED") {
    if (!gatewayPaymentId) return null;
    const duplicate = await isDuplicateCapture(tx, {
      purchaseId: purchase.id,
      settledBy: purchase.gatewayPaymentId,
      orderId,
      gatewayPaymentId,
    });
    return duplicate
      ? refundCapture(
          gatewayPaymentId,
          `duplicate capture on settled digital product order ${orderId}`,
        )
      : null;
  }

  const orderPayment = await tx.payment.findUnique({
    where: { paymentIntent: orderId },
  });
  const rejection = rejectionFor({
    purchase,
    orderPayment,
    orderId,
    gatewayPaymentId,
  });
  if (rejection)
    return refundCapture(rejection.paymentIntent, rejection.reason);

  const entitled = await tx.digitalProductPurchase.findFirst({
    where: {
      productId: purchase.productId,
      buyerId: purchase.buyerId,
      status: "SUCCEEDED",
      id: { not: purchase.id },
    },
    select: { id: true },
  });
  if (entitled) {
    return refundCapture(
      orderId,
      `capture on digital product order ${orderId}; the buyer already owns this product`,
    );
  }

  // Product lock before the purchase CAS: a file removal or takedown committed first is seen here.
  const deliverable = await lockDeliverableDigitalProduct(
    tx,
    purchase.productId,
  );
  if (deliverable === "NO_DELIVERABLE") {
    return refundCapture(
      orderId,
      `NO_DELIVERABLE capture on digital product order ${orderId}; the product has no verified file or was taken down`,
    );
  }
  if (deliverable === "NOT_SELLING") {
    Sentry.captureMessage(
      `[${RAIL}] capture on a product whose owner cannot sell: ${orderId}`,
      { level: "warning", tags: { subsystem: "payments" } },
    );
    return refundCapture(
      orderId,
      `NOT_SELLING capture on digital product order ${orderId}; its organisation is not active, does not host, or hosting organisations are off`,
    );
  }
  // A failed order is no longer the buyer's checkout: it settles only at the price on sale now.
  if (purchase.status === "FAILED") {
    const listed = await tx.digitalProduct.findUnique({
      where: { id: purchase.productId },
      select: { pricePaise: true },
    });
    if (listed?.pricePaise !== charge.originalAmount) {
      return refundCapture(
        orderId,
        `SUPERSEDED capture on digital product order ${orderId}; priced at ${charge.originalAmount}p, the product now costs ${listed?.pricePaise ?? "nothing"}p`,
      );
    }
  }
  // Earnings need an owner to pay; a product without one is refunded, never granted.
  const owner = saleOwnerOf(purchase.product);
  if (!owner) {
    Sentry.captureMessage(
      `[${RAIL}] capture on a product with no owner: ${orderId}`,
      { level: "error", tags: { subsystem: "payments" } },
    );
    return refundCapture(
      orderId,
      `NO_OWNER capture on digital product order ${orderId}; the product has no owner`,
    );
  }

  // Expected prior status in WHERE: PENDING, or FAILED for a late retry.
  const claimed = await tx.digitalProductPurchase.updateMany({
    where: { id: purchase.id, status: purchase.status },
    data: {
      status: "SUCCEEDED",
      ...(gatewayPaymentId ? { gatewayPaymentId } : {}),
    },
  });
  if (claimed.count === 0) return null;

  return settleProductSale(tx, {
    purchase,
    owner,
    orderPayment,
    orderId,
    gatewayPaymentId,
    capturedAt: await stampCapture(),
    method,
    chargedPaise,
    charge,
  });
}

/** The receipt for the purchase this order would settle, rendered before the transaction. */
async function receiptForOrder(
  orderId: string,
): Promise<DigitalProductReceipt | null> {
  const purchase = await prisma.digitalProductPurchase.findUnique({
    where: { gatewayOrderId: orderId },
    select: {
      id: true,
      buyerId: true,
      productId: true,
      amountPaise: true,
      status: true,
    },
  });
  if (purchase?.status !== "PENDING" && purchase?.status !== "FAILED") {
    return null;
  }
  return prepareDigitalProductReceipt({
    purchaseId: purchase.id,
    buyerId: purchase.buyerId,
    productId: purchase.productId,
    amountPaise: purchase.amountPaise,
  });
}

export async function handleDigitalProductPurchaseSuccess(
  orderId: string,
  gatewayPaymentId?: string,
  notes?: Record<string, string>,
  /** Captured paise from the payment entity; absent, the purchase stays PENDING. */
  capturedPaise?: number,
  /** Razorpay's `method` for the capture. */
  method?: string,
  /** What the door knows of when the gateway took the money. */
  captureTime?: CaptureTimeEvidence,
  /** The capture's currency as the gateway reported it; the dispatcher parks a foreign one before this rail. */
  currency?: string,
): Promise<ParkedCaptureOutcome | void> {
  // The receipt renders alongside the settled check; once settled it is null after one read.
  const [existing, receipt] = await Promise.all([
    prisma.payment.findUnique({
      where: { paymentIntent: orderId },
      select: {
        id: true,
        paymentStatus: true,
        amountPaise: true,
        gatewayPaymentId: true,
      },
    }),
    receiptForOrder(orderId),
  ]);
  if (
    existing?.paymentStatus === "SUCCEEDED" &&
    (capturedPaise === undefined || capturedPaise === existing.amountPaise) &&
    (!gatewayPaymentId ||
      !existing.gatewayPaymentId ||
      existing.gatewayPaymentId === gatewayPaymentId)
  ) {
    if (gatewayPaymentId && !existing.gatewayPaymentId) {
      await prisma.payment.updateMany({
        where: { id: existing.id, gatewayPaymentId: null },
        data: { gatewayPaymentId },
      });
    }
    return;
  }

  const { outcome, staged } = await prisma.$transaction(async (tx) => {
    const settled = await settleCapture(
      tx,
      orderId,
      gatewayPaymentId,
      notes,
      capturedPaise,
      method,
      captureTime,
      currency,
    );
    // The receipt obligation commits with the sale; a crash after commit leaves it staged.
    const emails: StagedRecipientEmail[] =
      settled?.kind === "settled"
        ? await stageDigitalProductReceipt(tx, receipt)
        : [];
    return { outcome: settled, staged: emails };
  });
  if (!outcome) return;
  if (outcome.kind === "parked") return outcome.outcome;
  // Post-commit and best effort, as the booking confirmation mints it.
  if (outcome.kind === "settled") {
    // Independent and both best effort, so neither waits on the other.
    await Promise.all([
      mintConsumerInvoiceBestEffort({ paymentId: outcome.paymentId }),
      flushDigitalProductReceipt(staged, EMAIL_BUDGET_MS.WEBHOOK),
    ]);
    return;
  }
  await refundStagedCapture(outcome, {
    orderId,
    dedupePrefix: "digital-product-capture",
  });
}

export async function handleDigitalProductPurchaseFailure(
  orderId: string,
): Promise<void> {
  // Only PENDING → FAILED; an out-of-order failure never unsettles a capture.
  await prisma.digitalProductPurchase.updateMany({
    where: { gatewayOrderId: orderId, status: "PENDING" },
    data: { status: "FAILED" },
  });
}
