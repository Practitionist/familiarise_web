/**
 * Discount codes as the console reads and writes them: the list's response
 * body, a code's state, what it gives, and the bounds checkout accepts.
 * Client-safe: no Prisma client, only its types.
 */

import type { Prisma } from "@prisma/client";
import { z } from "zod";

import { bpsAsPercent } from "@/lib/backoffice/fee-percent";
import { isWellFormedDiscount } from "@/lib/payments/pricing/derive-checkout-amount";
import { normalizeDiscountCode } from "@/lib/payments/pricing/discount-code";
import { formatCurrencyAmountDroppingZeroFraction } from "@/utils/formatting";

export const DISCOUNT_TYPES = ["PERCENTAGE", "FIXED_AMOUNT"] as const;
export type DiscountKind = (typeof DISCOUNT_TYPES)[number];

/** `maxUses` is a 32-bit integer column. */
export const INT_COLUMN_MAX = 2_147_483_647;

/** Letters, digits, hyphen and underscore: a code no buyer has to guess the spacing of. */
const CODE_PATTERN = /^[A-Z0-9][A-Z0-9_-]{2,31}$/;

/** A typed code in the form checkout looks up, refused unless it is 3 to 32 plain characters. */
export const discountCodeTextSchema = z
  .string()
  .transform(normalizeDiscountCode)
  .pipe(
    z
      .string()
      .regex(
        CODE_PATTERN,
        "A code is 3 to 32 letters, digits, hyphens or underscores.",
      ),
  );

export const discountCodeRowSchema = z.object({
  id: z.string(),
  code: z.string(),
  description: z.string(),
  discountType: z.enum(DISCOUNT_TYPES),
  /** PERCENTAGE only: basis points, 2100 is 21%. */
  percentBps: z.number().int().nullable(),
  /** FIXED_AMOUNT only: paise off. */
  amountPaise: z.number().int().nullable(),
  currency: z.string(),
  isActive: z.boolean(),
  expiresAt: z.string().nullable(),
  maxUses: z.number().int().nullable(),
  currentUses: z.number().int(),
  /** Paise; the most a PERCENTAGE code takes off. */
  maxDiscountPaise: z.number().int().nullable(),
  /** Whether any payment was priced with this code, counted use or not. */
  referencedByPayment: z.boolean(),
  createdAt: z.string(),
});
export type DiscountCodeRow = z.infer<typeof discountCodeRowSchema>;

/** One page of `GET /api/admin/discount-codes`. */
export const discountCodePageSchema = z.object({
  codes: z.array(discountCodeRowSchema),
  total: z.number().int().nonnegative(),
  page: z.number().int().positive(),
  limit: z.number().int().positive(),
});

export const DISCOUNT_CODE_STATES = [
  "ACTIVE",
  "PAUSED",
  "EXPIRED",
  "USED_UP",
] as const;
export type DiscountCodeState = (typeof DISCOUNT_CODE_STATES)[number];

export const DISCOUNT_CODE_STATE_LABEL: Record<DiscountCodeState, string> = {
  ACTIVE: "Active",
  PAUSED: "Paused",
  EXPIRED: "Expired",
  USED_UP: "Used up",
};

/**
 * A code's state at `now`, in the order checkout refuses it: paused, then
 * expired, then used up. Active is the one state a buyer can spend.
 */
export function discountCodeState(
  code: {
    isActive: boolean;
    expiresAt: Date | string | null;
    maxUses: number | null;
    currentUses: number;
  },
  now: Date,
): DiscountCodeState {
  if (!code.isActive) return "PAUSED";
  if (code.expiresAt && now > new Date(code.expiresAt)) return "EXPIRED";
  if (code.maxUses !== null && code.currentUses >= code.maxUses) {
    return "USED_UP";
  }
  return "ACTIVE";
}

/** The rows `discountCodeState` reads as `state` at `now`; `maxUses` is the column reference. */
export function discountCodeStateWhere(
  state: DiscountCodeState,
  now: Date,
  maxUses: Prisma.IntFieldRefInput<"DiscountCode">,
): Prisma.DiscountCodeWhereInput {
  if (state === "PAUSED") return { isActive: false };
  if (state === "EXPIRED") return { isActive: true, expiresAt: { lt: now } };
  const notExpired: Prisma.DiscountCodeWhereInput = {
    OR: [{ expiresAt: null }, { expiresAt: { gte: now } }],
  };
  const usesLeft: Prisma.DiscountCodeWhereInput =
    state === "USED_UP"
      ? { maxUses: { not: null }, currentUses: { gte: maxUses } }
      : { OR: [{ maxUses: null }, { currentUses: { lt: maxUses } }] };
  return { isActive: true, AND: [notExpired, usesLeft] };
}

/**
 * Whether a code's terms (the code, its type and its value) can no longer
 * change: a use is counted or a payment was priced with it.
 */
export function discountTermsLocked(code: {
  currentUses: number;
  referencedByPayment: boolean;
}): boolean {
  return code.currentUses > 0 || code.referencedByPayment;
}

interface DiscountTerms {
  discountType: DiscountKind;
  percentBps: number | null;
  amountPaise: number | null;
  maxDiscountPaise: number | null;
}

/**
 * Why checkout would not price these terms, or null when it would: the code
 * carries exactly the value its type reads, and only a percentage takes a cap.
 */
export function discountTermsRefusal(terms: DiscountTerms): string | null {
  if (!isWellFormedDiscount(terms)) {
    return terms.discountType === "PERCENTAGE"
      ? "A percentage is more than zero and at most 100, with no fixed amount."
      : "A fixed amount is more than zero, with no percentage.";
  }
  return terms.discountType === "FIXED_AMOUNT" &&
    terms.maxDiscountPaise !== null
    ? "Only a percentage code takes a cap."
    : null;
}

const rupees = (paise: number) =>
  formatCurrencyAmountDroppingZeroFraction(paise, "INR");

/** What a code takes off: "10% off, up to ₹300", "21.5% off" or "₹200 off". */
export function describeDiscount(terms: DiscountTerms): string {
  if (terms.discountType === "FIXED_AMOUNT") {
    return `${rupees(terms.amountPaise ?? 0)} off`;
  }
  const percent = `${bpsAsPercent(terms.percentBps ?? 0)} off`;
  return terms.maxDiscountPaise === null
    ? percent
    : `${percent}, up to ${rupees(terms.maxDiscountPaise)}`;
}

/** Uses so far, against the limit when there is one: "12 of 100" or "12". */
export function describeUses(code: {
  currentUses: number;
  maxUses: number | null;
}): string {
  return code.maxUses === null
    ? String(code.currentUses)
    : `${code.currentUses} of ${code.maxUses}`;
}
