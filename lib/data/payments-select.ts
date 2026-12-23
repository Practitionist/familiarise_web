/**
 * Shared Prisma select shapes for the payment-reading surfaces.
 *
 * The admin payment routes and the consultee's own payment history ask for
 * overlapping slices of the same row, and they had drifted into copies of each
 * other. Copies matter here for a specific reason: these selects are the
 * privacy boundary. `Dispute` carries `internalNotes` and `evidence` and
 * `Refund` carries `metadata` and `failureReason`, none of which is rendered
 * and none of which should reach a browser because a route happened to
 * over-fetch. Naming the columns once means a new column is not silently
 * exposed by whichever copy someone forgot to update.
 *
 * These are plain literal objects rather than `Prisma.validator` calls so they
 * can be spread into either an `include` or a nested `select`; the call sites
 * still type-check against the generated client.
 */

/** #1365 — the statutory B2C tax invoice attached to a payment. Number and
 *  date only; the document itself is behind the signed-URL download route. */
export const CONSUMER_INVOICE_SUMMARY_SELECT = {
  id: true,
  invoiceNumber: true,
  issuedAt: true,
} as const;

/** The discount actually applied, as both payment surfaces render it. */
export const DISCOUNT_CODE_SUMMARY_SELECT = {
  code: true,
  discountType: true,
  percentBps: true,
  amountPaise: true,
} as const;

/** #776 — refund visibility. Without it a cancelled-with-refund booking reads
 *  "SUCCEEDED" in the payment history forever. These are the columns every
 *  surface renders; operator-only fields are deliberately absent. */
export const REFUND_SUMMARY_SELECT = {
  id: true,
  amountPaise: true,
  status: true,
  reason: true,
  createdAt: true,
  updatedAt: true,
} as const;

/** The buyer's refund details: the gateway refund id is the support reference;
 *  `failureReason` stays server-side and the page shows fixed copy instead. */
export const BUYER_REFUND_DETAIL_SELECT = {
  ...REFUND_SUMMARY_SELECT,
  refundId: true,
  updatedAt: true,
} as const;

/** The operator view adds the gateway's own refund id, the rail and what a plan
 *  refund was for, which the buyer's history has no use for. */
export const ADMIN_REFUND_SELECT = {
  ...REFUND_SUMMARY_SELECT,
  refundId: true,
  paymentGateway: true,
  purpose: true,
} as const;

/** Download evidence an operator weighs before refunding a digital product sale. */
export const ADMIN_DIGITAL_PRODUCT_PURCHASE_SELECT = {
  status: true,
  firstDownloadedAt: true,
  product: { select: { title: true } },
  _count: { select: { downloads: true } },
} as const;

/** Operator dispute view. `internalNotes` and `evidence` stay out. */
export const ADMIN_DISPUTE_SELECT = {
  id: true,
  disputeId: true,
  amountPaise: true,
  status: true,
  reason: true,
  createdAt: true,
} as const;

/** #1675 — which rail funded a buyer's row and for how much. `sourceRef` (a
 *  wallet, invoice or programme id) is an org billing internal and stays out. */
export const FUNDING_LEG_SUMMARY_SELECT = {
  source: true,
  amountPaise: true,
} as const;

/** The buyer's own view of one Payment row, as `derivePaymentPresentation`
 *  reads it (lib/dashboard/money-state.ts): the amount line, the rail, the
 *  receipt pointers, live refunds and the dispute status — never gateway ids.
 *  Shared by the history row and its CHARGE_MEMBER co-pay children. */
export const BUYER_PAYMENT_DISPLAY_SELECT = {
  id: true,
  amountPaise: true,
  originalAmountPaise: true,
  taxAmountPaise: true,
  welcomeDiscountPaise: true,
  paymentStatus: true,
  paymentMethod: true,
  paymentGateway: true,
  receiptUrl: true,
  expiresAt: true,
  createdAt: true,
  // A refund recorded with the cancel and not sent yet.
  refundOwedPaise: true,
  consumerInvoice: { select: CONSUMER_INVOICE_SUMMARY_SELECT },
  legs: { select: FUNDING_LEG_SUMMARY_SELECT },
  // Buyer-side only: a withdrawn refund row is an operator's concern.
  refunds: {
    where: { deletedAt: null },
    select: REFUND_SUMMARY_SELECT,
    orderBy: { createdAt: "desc" },
  },
  disputes: { select: { status: true } },
} as const;
