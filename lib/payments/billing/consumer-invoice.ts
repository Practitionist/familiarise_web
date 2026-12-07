/**
 * B2C (personal-consultee) tax invoices and credit notes — #1365.
 *
 * The platform bills as PRINCIPAL supplier for GST (ADR 26): checkout charges
 * 18% on the discounted price and settlement credits GST_PAYABLE. What was
 * missing was the DOCUMENT trail — a consumer paid tax and received nothing
 * that a GST officer, or the buyer's own accountant, would recognise as a tax
 * invoice. This module mints that document, and the s.34 credit note that
 * reverses it on a refund.
 *
 * It is document-only. Nothing here posts to the ledger, and nothing here
 * derives tax from a rate: the tax heads are split out of the tax the buyer
 * was actually charged, so the invoice agrees with the GST_PAYABLE credit to
 * the paise. A rate-derived figure would drift from it the first time rounding
 * or a discount changed the base.
 *
 * This module must never import a PDF renderer — it is called from the
 * checkout and webhook transaction paths, and pulling a rendering engine into
 * those bundles is both a cold-start cost and a needless failure surface.
 * Rendering lives in lib/pdf/, behind the download routes, and a CI grep keeps
 * the renderer package out of lib/payments entirely.
 */

import prisma, { type Tx } from "@/lib/prisma";
import { reportSentryError } from "@/lib/observability/report";
import { recordSystemEventSafe } from "@/lib/enterprise/system-events";
import { numericStateCode } from "@/lib/compliance/state-codes";
import { prorate, sumPaise } from "@/lib/payments/utils/money";
import { deriveGstBreakdown } from "@/lib/compliance/gst";
import {
  DIGITAL_PRODUCT_SAC_CODES,
  TAX_CONSTANTS,
} from "@/lib/payments/payouts/constants";
import {
  COMMERCIAL_CREDIT_NOTE_REASON_PREFIX,
  isPastGstCreditNoteCutoff,
} from "@/lib/compliance/gst-credit-note-cutoff";
import { REGISTERED_OFFICE } from "@/lib/company";
import {
  configuredGstin,
  getPlatformSupplier,
  resolveSupplierStateCode,
} from "@/lib/pdf/supplier";
import { generateConsumerInvoiceNumber } from "@/lib/payments/billing/invoice-numbering";
import { generateConsumerCreditNoteNumber } from "@/lib/payments/billing/credit-note-numbering";
import type {
  RefundStatus,
  PaymentLegSource,
  PlaceOfSupplySource,
  Prisma,
} from "@prisma/client";

/** 18% expressed in basis points — recorded on the document, never used to
 *  re-derive the heads. */
const CONSUMER_TAX_RATE_BPS = 1800;

/** Rule 46: a B2C invoice of ₹50,000 or more must carry the recipient's name,
 *  address and state. */
const RULE_46_ADDRESS_THRESHOLD_PAISE = 5_000_000;

export interface ConsumerInvoiceTax {
  taxableValuePaise: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
  totalPaise: number;
  placeOfSupply: string | null;
  placeOfSupplySource: PlaceOfSupplySource;
  /** Machine-readable classification, mirroring `deriveGstBreakdown.reason`,
   *  so an unusual document can be found in the register without re-deriving. */
  reason: string;
}

/**
 * Split the tax a consumer was already charged into the correct GST heads.
 *
 * PURE — no I/O, no clock, no environment beyond what the caller passes in.
 *
 * Place of supply for a B2C supply follows s.12(2)(b) IGST Act: where the
 * recipient's address is not on record, the place of supply is the SUPPLIER's
 * location. That is the exact opposite of the B2B fallback in
 * `deriveGstBreakdown`, which reports IGST on an unknown buyer state as a
 * deliberate audit signal — a registered buyer is expected to have a state, so
 * a missing one is a defect. For a consumer it is the statutory norm, so an
 * absent state produces an intra-state (CGST+SGST) document, not IGST.
 *
 * @param buyerStateCode alpha or numeric; normalised here.
 * @param supplierStateCode the platform's own state (the GSTIN's first two digits).
 */
export function deriveConsumerInvoiceTax(params: {
  /** Tax-inclusive amount the buyer was charged, paise. */
  totalPaise: number;
  /** The tax component of that amount, paise (`Payment.taxAmountPaise`). */
  taxAmountPaise: number;
  buyerStateCode: string | null;
  supplierStateCode: string | null;
  buyerCountry: string;
}): ConsumerInvoiceTax {
  const totalPaise = params.totalPaise;
  const taxAmountPaise = params.taxAmountPaise;
  // Never re-derived from a rate: this is the figure the buyer actually paid,
  // and it must agree with the GST_PAYABLE credit settlement posted.
  const taxableValuePaise = totalPaise - taxAmountPaise;

  const buyerState = numericStateCode(null, params.buyerStateCode);
  const supplierState = numericStateCode(null, params.supplierStateCode);

  // Cross-border supply of services: zero-rated only under a live LUT, and
  // taxable at 18% IGST otherwise. That gate already exists and is the single
  // place the LUT is read, so delegate rather than re-implement it, then map
  // the result into this shape.
  if (params.buyerCountry !== "IN") {
    const gst = deriveGstBreakdown({
      subtotalPaise: taxableValuePaise,
      supplierStateCode: params.supplierStateCode,
      buyerStateCode: params.buyerStateCode,
      buyerCountry: params.buyerCountry,
      hsnCode: TAX_CONSTANTS.HSN_CODES.CONSULTING,
    });
    // Take the CLASSIFICATION from the gate (zero-rated under a live LUT, or
    // taxable as IGST without one) but keep the AMOUNTS anchored to what the
    // buyer was charged, so `taxable + heads == total` still holds exactly. A
    // rate-recomputed head would make the document disagree with the payment,
    // and the register's own arithmetic check exists to surface the residual
    // case where an export was charged nothing while no LUT was on file.
    const zeroRated = gst.reason === "ZERO_RATED_EXPORT";
    return {
      taxableValuePaise,
      cgstPaise: 0,
      sgstPaise: 0,
      igstPaise: zeroRated ? 0 : taxAmountPaise,
      totalPaise: zeroRated ? taxableValuePaise : totalPaise,
      placeOfSupply: gst.placeOfSupply,
      placeOfSupplySource: buyerState
        ? "DECLARED_AT_CHECKOUT"
        : "SUPPLIER_DEFAULT_12_2_B",
      reason: gst.reason,
    };
  }

  // s.12(2)(b): no address of the recipient on record ⇒ the supply is placed
  // at the supplier's location, which makes it intra-state. New domestic B2C
  // checkouts always carry the buyer's state; this serves older payments.
  const placeOfSupply = buyerState ?? supplierState;
  const intraState = !buyerState || buyerState === supplierState;

  if (intraState) {
    // Deterministic split — floor CGST and let SGST absorb the odd paise, so
    // the two heads sum to the charged tax exactly (same rule as the B2B
    // split, so the two document families never disagree by a paise).
    const cgstPaise = Math.floor(taxAmountPaise / 2);
    return {
      taxableValuePaise,
      cgstPaise,
      sgstPaise: taxAmountPaise - cgstPaise,
      igstPaise: 0,
      totalPaise,
      placeOfSupply,
      placeOfSupplySource: buyerState
        ? "DECLARED_AT_CHECKOUT"
        : "SUPPLIER_DEFAULT_12_2_B",
      reason: buyerState ? "INTRA_STATE_CGST_SGST" : "SUPPLIER_DEFAULT_12_2_B",
    };
  }

  return {
    taxableValuePaise,
    cgstPaise: 0,
    sgstPaise: 0,
    igstPaise: taxAmountPaise,
    totalPaise,
    placeOfSupply,
    placeOfSupplySource: "DECLARED_AT_CHECKOUT",
    reason: "INTER_STATE_IGST",
  };
}

/** The GSTIN and the registered office disagree; the caller refuses, it never picks one. */
export class SupplierStateMismatchError extends Error {
  constructor(readonly mismatch: { fromGstin: string; registered: string }) {
    super(
      `Supplier state is ambiguous: PLATFORM_GSTIN says "${mismatch.fromGstin}", the registered office in lib/company.ts says "${mismatch.registered}".`,
    );
    this.name = "SupplierStateMismatchError";
  }
}

/**
 * The platform's own numeric state for the org rails: the GSTIN's, or the
 * registered office's while no GSTIN is set. Throws on a GSTIN from another state.
 */
export function supplierStateCode(): string {
  const { stateCode, mismatch } = resolveSupplierStateCode(
    configuredGstin(),
    REGISTERED_OFFICE.stateCode,
  );
  if (mismatch) throw new SupplierStateMismatchError(mismatch);
  return stateCode ?? REGISTERED_OFFICE.stateCode;
}

/** Funding sources that make a payment ORG-funded. Those supplies are invoiced
 *  to the organization on its own series and must never get a second document
 *  on the consumer series. */
const ORG_FUNDED_LEG_SOURCES: readonly PaymentLegSource[] = [
  "WALLET",
  "LICENSE",
  "INVOICE_ACCRUAL",
  "OVERAGE_INVOICE_ACCRUAL",
];

/** Refund states that owe a credit note; an invoice is never minted after one exists. */
export const CREDIT_NOTE_REFUND_STATUSES: RefundStatus[] = [
  "PENDING",
  "SUCCEEDED",
];

/** The static half of {@link mintConsumerInvoice}'s eligibility, so a bounded
 *  healer never spends its bite on payments the consumer series always skips. */
export const CONSUMER_INVOICEABLE_PAYMENT_WHERE = {
  billableToOrgInvoiceId: null,
  legs: { none: { source: { in: [...ORG_FUNDED_LEG_SOURCES] } } },
  OR: [{ amountPaise: { gt: 0 } }, { creditUsages: { some: {} } }],
  // Only a supply priced while registered gets a tax invoice; a null stamp predates it.
  gstRegime: "REGISTERED",
} satisfies Prisma.PaymentWhereInput;

/**
 * Which record supplied the buyer's state. Recorded on the invoice because a
 * state defaulted under s.12(2)(b) is indistinguishable from a declared
 * home-state supply once it has been written down.
 */
function resolvePlaceOfSupplySource(
  declaredStateCode: string | null,
  profileStateCode: string | null,
): PlaceOfSupplySource {
  if (declaredStateCode) return "DECLARED_AT_CHECKOUT";
  if (profileStateCode) return "PROFILE_ON_RECORD";
  return "SUPPLIER_DEFAULT_12_2_B";
}

let supplierUnconfiguredLogged = false;

/**
 * Mint the statutory tax invoice for one successful consumer payment.
 *
 * Idempotent on `paymentId`: the probe runs BEFORE a number is allocated, so a
 * webhook redelivery re-reads the existing invoice instead of burning a
 * gapless Rule 46 sequence number.
 *
 * Silently no-ops (returns null) rather than throwing, because the callers are
 * booking-confirmation paths: a buyer's confirmed session must never roll back
 * because a document could not be produced. The register export re-attempts
 * every un-invoiced payment monthly, so a no-op here is recoverable.
 *
 * Must run inside a transaction.
 */
export async function mintConsumerInvoice(
  tx: Tx,
  params: { paymentId: string },
): Promise<{ consumerInvoiceId: string | null }> {
  // Probe FIRST — before any sequence allocation (#1365).
  const existing = await tx.consumerInvoice.findUnique({
    where: { paymentId: params.paymentId },
    select: { id: true },
  });
  if (existing) return { consumerInvoiceId: existing.id };

  const payment = await tx.payment.findUnique({
    where: { id: params.paymentId },
    select: {
      id: true,
      amountPaise: true,
      taxAmountPaise: true,
      currency: true,
      paymentStatus: true,
      deletedAt: true,
      buyerCountry: true,
      gstRegime: true,
      consumerStateCode: true,
      billableToOrgInvoiceId: true,
      createdAt: true,
      userId: true,
      legs: { select: { source: true } },
      creditUsages: { select: { originalAmountPaise: true } },
      digitalProductPurchase: {
        select: { product: { select: { category: true } } },
      },
      refunds: {
        where: { status: { in: CREDIT_NOTE_REFUND_STATUSES } },
        select: { id: true },
        take: 1,
      },
      user: {
        select: {
          id: true,
          name: true,
          email: true,
          address: true,
          city: true,
          consulteeProfile: { select: { billingStateCode: true } },
        },
      },
    },
  });

  if (!payment) return { consumerInvoiceId: null };
  if (payment.deletedAt !== null || payment.paymentStatus !== "SUCCEEDED") {
    return { consumerInvoiceId: null };
  }
  // A refund here would get no credit note, so a refunded supply is left to ops.
  if (payment.refunds.length > 0) return { consumerInvoiceId: null };
  // Unregistered or unstamped (pre-stamp sales were all unregistered): a receipt only.
  if (payment.gstRegime !== "REGISTERED") return { consumerInvoiceId: null };

  // Org-funded supplies are invoiced to the organization, on the org series.
  if (
    payment.billableToOrgInvoiceId !== null ||
    payment.legs.some((leg) => ORG_FUNDED_LEG_SOURCES.includes(leg.source))
  ) {
    return { consumerInvoiceId: null };
  }

  const supplier = getPlatformSupplier();
  if (!supplier) {
    // Fail closed, logged once per process; the heal-consumer-invoices run
    // records the same gap as a config skip, so it stays out of Sentry.
    if (!supplierUnconfiguredLogged) {
      supplierUnconfiguredLogged = true;
      console.warn(
        JSON.stringify({
          event: "consumer_invoice_supplier_unconfigured",
          reason:
            "PLATFORM_GSTIN is unset, malformed, or from another state than the registered office; consumer tax invoices are not being issued.",
        }),
      );
    }
    return { consumerInvoiceId: null };
  }

  // The gateway charge is net of referral credits, but the SUPPLY is the full
  // pre-credit consideration — a platform-issued credit is a discount we fund,
  // not a reduction of the value supplied. Reconstruct it exactly.
  const creditsAppliedPaise = payment.creditUsages.reduce(
    (sum, usage) => sum + usage.originalAmountPaise,
    0,
  );
  const totalPaise = payment.amountPaise + creditsAppliedPaise;
  if (totalPaise <= 0) return { consumerInvoiceId: null };

  const declaredStateCode = payment.consumerStateCode;
  const profileStateCode =
    payment.user.consulteeProfile?.billingStateCode ?? null;
  const buyerStateCode = declaredStateCode ?? profileStateCode;

  // getPlatformSupplier() only returns a GSTIN from the registered office's state.
  const supplierStateCode =
    numericStateCode(supplier.gstin, null) ?? REGISTERED_OFFICE.stateCode;

  const tax = deriveConsumerInvoiceTax({
    totalPaise,
    taxAmountPaise: payment.taxAmountPaise,
    buyerStateCode,
    supplierStateCode,
    buyerCountry: payment.buyerCountry ?? "IN",
  });

  // The derivation only knows whether it HAD a buyer state; which record it
  // came from is this function's knowledge.
  const placeOfSupplySource = resolvePlaceOfSupplySource(
    declaredStateCode,
    profileStateCode,
  );

  const issuedAt = new Date();
  const { invoiceNumber, fiscalYear } = await generateConsumerInvoiceNumber(
    tx,
    issuedAt,
  );

  const buyerAddress =
    [payment.user.address, payment.user.city]
      .filter((part): part is string => Boolean(part?.trim()))
      .join(", ") || null;

  const created = await tx.consumerInvoice.create({
    data: {
      paymentId: payment.id,
      userId: payment.userId,
      invoiceNumber,
      fiscalYear,
      supplierName: supplier.name,
      supplierGstin: supplier.gstin,
      supplierAddress: supplier.address,
      // The same variable the derivation above used, so the stored state and
      // the heads on the document can never disagree.
      supplierStateCode,
      buyerName: payment.user.name ?? payment.user.email,
      buyerEmail: payment.user.email,
      buyerAddress,
      buyerStateCode: numericStateCode(null, buyerStateCode),
      placeOfSupplySource,
      placeOfSupply: tax.placeOfSupply,
      taxableValuePaise: tax.taxableValuePaise,
      cgstPaise: tax.cgstPaise,
      sgstPaise: tax.sgstPaise,
      igstPaise: tax.igstPaise,
      totalPaise: tax.totalPaise,
      currency: payment.currency,
      // A digital product sale carries its category's SAC; every other supply is coaching.
      sacCode: payment.digitalProductPurchase
        ? DIGITAL_PRODUCT_SAC_CODES[
            payment.digitalProductPurchase.product.category
          ]
        : TAX_CONSTANTS.HSN_CODES.CONSULTING,
      taxRateBps: CONSUMER_TAX_RATE_BPS,
      // The supply happened when the buyer paid, not when we got around to
      // documenting it; `issuedAt` is always now (a back-dated issue date on a
      // gapless series is a Rule 46 breach).
      supplyDate: payment.createdAt,
      issuedAt,
      needsBuyerAddress:
        totalPaise >= RULE_46_ADDRESS_THRESHOLD_PAISE &&
        (buyerAddress === null || buyerStateCode === null),
    },
    select: { id: true },
  });

  return { consumerInvoiceId: created.id };
}

/** The figures one credit note carries, once the invoice's remaining
 *  creditable value and the head-rounding rule have both been applied. */
export interface ConsumerCreditNoteAmounts {
  creditedTotalPaise: number;
  taxableValuePaise: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
}

/** Correlation id prefix of the one finding an invoice gets when a tax head was credited past it. */
export const CREDIT_NOTE_HEAD_OVER_PREFIX = "credit-note-head-over:";

export type ConsumerCreditNoteDerivation =
  | {
      outcome: "CREDIT";
      amounts: ConsumerCreditNoteAmounts;
      /** A head the earlier notes already credited past the invoice's; it gets nothing here. */
      headOverCredited: boolean;
    }
  | {
      outcome: "FULLY_CREDITED";
      /** A head the notes already issued credited past the invoice's. */
      headOverCredited: boolean;
    }
  | { outcome: "NOTHING_TO_CREDIT" };

const TAX_HEADS = ["cgstPaise", "sgstPaise", "igstPaise"] as const;
type TaxHeads = Record<(typeof TAX_HEADS)[number], number>;

/**
 * Size one s.34 credit note against what is still creditable on its invoice.
 *
 * PURE — no I/O, no clock, integer paise throughout.
 *
 * The cap is CUMULATIVE. A partial refund and a later lost chargeback are two
 * different idempotency keys against one invoice, so neither probe short-
 * circuits the other and a per-note cap lets them credit past 100% of the
 * supply, which understates the period's output tax on the outward register.
 *
 * Each head is a RUNNING TOTAL: the note carries the tax due on everything
 * returned so far (the invoice's head × returned ÷ invoice total, rounded),
 * less what the earlier notes carried on that head. So no head passes the
 * invoice's at any step, and the notes of a full return sum to it exactly. A
 * head already credited past what is due gets nothing, never a negative.
 *
 * A note's tax never exceeds its own total, so the taxable value is never
 * negative; tax that does not fit falls due on the next note. A commercial
 * note carried no tax: its grossed-up value counts as returned, and the tax it
 * could not carry counts as credited, so no later note picks it up.
 */
export function deriveConsumerCreditNoteAmounts(params: {
  invoiceTotalPaise: number;
  invoiceCgstPaise: number;
  invoiceSgstPaise: number;
  invoiceIgstPaise: number;
  /** What the notes already issued took of the invoice: tax notes at their total, commercial ones grossed up. */
  alreadyCreditedPaise: number;
  /** Tax heads the notes already issued carried. */
  alreadyCreditedTax: TaxHeads;
  /** The part of `alreadyCreditedPaise` commercial notes took. */
  commercialGrossPaise: number;
  requestedPaise: number;
}): ConsumerCreditNoteDerivation {
  const invoiceTax: TaxHeads = {
    cgstPaise: params.invoiceCgstPaise,
    sgstPaise: params.invoiceSgstPaise,
    igstPaise: params.invoiceIgstPaise,
  };
  const headOverCredited = TAX_HEADS.some(
    (head) => params.alreadyCreditedTax[head] > invoiceTax[head],
  );
  const creditablePaise =
    params.invoiceTotalPaise - params.alreadyCreditedPaise;
  if (creditablePaise <= 0) {
    return { outcome: "FULLY_CREDITED", headOverCredited };
  }

  const creditedTotalPaise = Math.min(
    Math.max(params.requestedPaise, 0),
    creditablePaise,
  );
  if (creditedTotalPaise <= 0) return { outcome: "NOTHING_TO_CREDIT" };

  const returnedSoFarPaise = params.alreadyCreditedPaise + creditedTotalPaise;
  const tax: TaxHeads = { cgstPaise: 0, sgstPaise: 0, igstPaise: 0 };
  let roomPaise = creditedTotalPaise;
  for (const head of TAX_HEADS) {
    const credited = params.alreadyCreditedTax[head];
    const duePaise = prorate(
      invoiceTax[head],
      returnedSoFarPaise,
      params.invoiceTotalPaise,
      "round",
    );
    const commercialPaise = prorate(
      invoiceTax[head],
      params.commercialGrossPaise,
      params.invoiceTotalPaise,
      "round",
    );
    tax[head] = Math.min(
      Math.max(duePaise - credited - commercialPaise, 0),
      roomPaise,
    );
    roomPaise -= tax[head];
  }
  return {
    outcome: "CREDIT",
    amounts: {
      creditedTotalPaise,
      taxableValuePaise: roomPaise,
      ...tax,
    },
    headOverCredited,
  };
}

/**
 * Mint the s.34 credit note that reverses part or all of a consumer invoice.
 *
 * Idempotent on the trigger (`refundId` or `disputeId`, both @unique), probed
 * before any number is allocated. No-op when the payment never had a consumer
 * invoice — an org-funded refund is handled by `mintRefundCreditNote` on the
 * org series instead.
 *
 * The reversal is proportional over the tax-INCLUSIVE total, capped at what
 * the invoice still has left to credit, and each head is a running total of
 * the tax due on everything returned so far.
 */
export async function mintConsumerCreditNote(
  tx: Tx,
  params: {
    paymentId: string;
    amountPaise: number;
    reason: string;
    refundId?: string;
    disputeId?: string;
    now?: Date;
  },
): Promise<{ consumerCreditNoteId: string | null }> {
  if (Boolean(params.refundId) === Boolean(params.disputeId)) {
    throw new TypeError(
      "mintConsumerCreditNote: exactly one of refundId/disputeId must be set",
    );
  }

  // Probe FIRST, for the same reason the invoice does.
  const existing = await tx.consumerCreditNote.findUnique({
    where: params.refundId
      ? { refundId: params.refundId }
      : { disputeId: params.disputeId! },
    select: { id: true },
  });
  if (existing) return { consumerCreditNoteId: existing.id };

  const invoice = await tx.consumerInvoice.findUnique({
    where: { paymentId: params.paymentId },
    select: {
      id: true,
      supplyDate: true,
      taxableValuePaise: true,
      cgstPaise: true,
      sgstPaise: true,
      igstPaise: true,
      totalPaise: true,
    },
  });
  if (!invoice || invoice.totalPaise <= 0) {
    return { consumerCreditNoteId: null };
  }

  // Lock the parent ConsumerInvoice row so two concurrent triggers (e.g., a
  // partial refund racing a lost dispute) serialize on the cumulative cap.
  await tx.$executeRaw`SELECT id FROM "ConsumerInvoice" WHERE id = ${invoice.id} FOR UPDATE`;
  const taxNotes = await tx.consumerCreditNote.aggregate({
    where: { consumerInvoiceId: invoice.id, isCommercial: false },
    _sum: {
      totalPaise: true,
      cgstPaise: true,
      sgstPaise: true,
      igstPaise: true,
    },
  });
  const commercialNotes = await tx.consumerCreditNote.aggregate({
    where: { consumerInvoiceId: invoice.id, isCommercial: true },
    _sum: { taxableValuePaise: true },
  });
  // A commercial note carries no tax, so it consumes its value grossed up at the invoice's rate.
  const commercialGross =
    invoice.taxableValuePaise > 0
      ? prorate(
          sumPaise(commercialNotes._sum.taxableValuePaise),
          invoice.totalPaise,
          invoice.taxableValuePaise,
          "round",
        )
      : 0;
  const derived = deriveConsumerCreditNoteAmounts({
    invoiceTotalPaise: invoice.totalPaise,
    invoiceCgstPaise: invoice.cgstPaise,
    invoiceSgstPaise: invoice.sgstPaise,
    invoiceIgstPaise: invoice.igstPaise,
    // Aggregations bypass the money result extension — see lib/prisma-extensions.
    alreadyCreditedPaise: sumPaise(taxNotes._sum.totalPaise) + commercialGross,
    alreadyCreditedTax: {
      cgstPaise: sumPaise(taxNotes._sum.cgstPaise),
      sgstPaise: sumPaise(taxNotes._sum.sgstPaise),
      igstPaise: sumPaise(taxNotes._sum.igstPaise),
    },
    commercialGrossPaise: commercialGross,
    requestedPaise: params.amountPaise,
  });
  if (derived.outcome !== "NOTHING_TO_CREDIT" && derived.headOverCredited) {
    // One finding per invoice, under the invoice's row lock: the notes cannot put it right, a person must.
    const correlationId = `${CREDIT_NOTE_HEAD_OVER_PREFIX}${invoice.id}`;
    const standing = await tx.systemEvent.findFirst({
      where: { correlationId },
      select: { id: true },
    });
    if (!standing) {
      await recordSystemEventSafe({
        organizationId: null,
        category: "PAYMENT",
        severity: "ERROR",
        message: `Consumer invoice ${invoice.id}: earlier credit notes credited a tax head past the invoice's; later notes credit nothing on that head and the difference needs reconciling`,
        context: {
          paymentId: params.paymentId,
          consumerInvoiceId: invoice.id,
          invoiceCgstPaise: invoice.cgstPaise,
          invoiceSgstPaise: invoice.sgstPaise,
          invoiceIgstPaise: invoice.igstPaise,
          creditedCgstPaise: sumPaise(taxNotes._sum.cgstPaise),
          creditedSgstPaise: sumPaise(taxNotes._sum.sgstPaise),
          creditedIgstPaise: sumPaise(taxNotes._sum.igstPaise),
        },
        correlationId,
        db: tx,
      });
    }
  }
  if (derived.outcome === "FULLY_CREDITED") {
    // Not a silent no-op: the caller believes it reversed money, and an
    // over-credit attempt means a refund and a chargeback both landed on one
    // payment. That needs an operator, not a swallowed return.
    //
    // It does not need a pager, though. The cumulative cap from #1393 refusing
    // a second reversal is the cap WORKING — no money moved, the invoice is
    // intact, and the operator's job is reconciliation rather than incident
    // response. `recordSystemError` escalates to Sentry at the default error
    // level, so this outcome opened an error-level issue every time it fired.
    // The durable SystemEvent row is kept exactly as it was; only the Sentry
    // report is downgraded to the modelled-refusal shape used elsewhere.
    const refusal = new Error(
      `ConsumerInvoice ${invoice.id} is credited in full; ${params.amountPaise}p could not be reversed.`,
    );
    await recordSystemEventSafe({
      organizationId: null,
      category: "PAYMENT",
      severity: "ERROR",
      message: `Consumer credit note not minted: invoice already fully credited: ${refusal.message}`,
      context: {
        paymentId: params.paymentId,
        refundId: params.refundId ?? null,
        disputeId: params.disputeId ?? null,
        errorMessage: refusal.message,
      },
      db: tx,
    });
    reportSentryError(refusal, {
      subsystem: "payments",
      op: "mintConsumerCreditNote",
      level: "warning",
      expected: true,
      extra: {
        consumerInvoiceId: invoice.id,
        paymentId: params.paymentId,
        refundId: params.refundId ?? null,
        disputeId: params.disputeId ?? null,
      },
    });
    return { consumerCreditNoteId: null };
  }
  if (derived.outcome === "NOTHING_TO_CREDIT") {
    return { consumerCreditNoteId: null };
  }
  const commercial = isPastGstCreditNoteCutoff(invoice.supplyDate, params.now);
  const amounts = commercial
    ? {
        ...derived.amounts,
        cgstPaise: 0,
        sgstPaise: 0,
        igstPaise: 0,
        creditedTotalPaise: derived.amounts.taxableValuePaise,
      }
    : derived.amounts;

  const issuedAt = params.now ?? new Date();
  const { creditNoteNumber, fiscalYear } =
    await generateConsumerCreditNoteNumber(tx, issuedAt);

  const created = await tx.consumerCreditNote.create({
    data: {
      creditNoteNumber,
      fiscalYear,
      consumerInvoiceId: invoice.id,
      refundId: params.refundId ?? null,
      disputeId: params.disputeId ?? null,
      reason: commercial
        ? `${COMMERCIAL_CREDIT_NOTE_REASON_PREFIX}${params.reason}`
        : params.reason,
      isCommercial: commercial,
      taxableValuePaise: amounts.taxableValuePaise,
      cgstPaise: amounts.cgstPaise,
      sgstPaise: amounts.sgstPaise,
      igstPaise: amounts.igstPaise,
      totalPaise: amounts.creditedTotalPaise,
      issuedAt,
    },
    select: { id: true },
  });

  return { consumerCreditNoteId: created.id };
}

/**
 * Mint the tax invoice for a confirmed payment, swallowing every failure.
 *
 * Both confirmation paths — the capture webhook and checkout's instant-confirm
 * branch — need exactly this behaviour, and it is the behaviour that matters
 * most: a booking the buyer has already paid for must never roll back because
 * a document could not be produced. Failures are reported at warning level and
 * the monthly outward-supplies register re-attempts anything that was missed,
 * so a lost mint is a delay rather than a lost document.
 *
 * The locator accepts either identifier because the webhook already holds the
 * row id while checkout only knows the gateway intent it just created; the
 * lookup is inside the guard for the same reason the mint is.
 */
export async function mintConsumerInvoiceBestEffort(
  locator: { paymentId: string } | { paymentIntent: string },
): Promise<{ consumerInvoiceId: string | null }> {
  try {
    let paymentId: string;
    if ("paymentId" in locator) {
      paymentId = locator.paymentId;
    } else {
      const committed = await prisma.payment.findUnique({
        where: { paymentIntent: locator.paymentIntent },
        select: { id: true },
      });
      if (!committed) return { consumerInvoiceId: null };
      paymentId = committed.id;
    }
    return await prisma.$transaction((tx) =>
      mintConsumerInvoice(tx, { paymentId }),
    );
  } catch (invoiceError) {
    reportSentryError(invoiceError, {
      subsystem: "payments",
      level: "warning",
    });
    console.error(
      "⚠️ Failed to mint the consumer tax invoice:",
      JSON.stringify(locator),
      invoiceError,
    );
    return { consumerInvoiceId: null };
  }
}
