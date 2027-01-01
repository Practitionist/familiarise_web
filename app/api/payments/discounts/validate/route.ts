import * as Sentry from "@sentry/nextjs";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import prisma from "@/lib/prisma";
import { DiscountType } from "@prisma/client";
import { getSession } from "@/lib/auth-server";
import { discountLimiter, applyRateLimit } from "@/lib/rate-limit";
import {
  computeDiscountPaise,
  isWellFormedDiscount,
} from "@/lib/payments/pricing/derive-checkout-amount";
import { normalizeDiscountCode } from "@/lib/payments/pricing/discount-code";
import { platformFundedCapPaise } from "@/lib/payments/pricing/platform-funded-cap";
import { currentGstRegime } from "@/lib/payments/tax/gst-regime";
import { isRefusal } from "@/lib/errors/refusal";
import { resolveCheckoutAttribution } from "@/lib/referrals/attribution";
import { ownOpenOrderHoldsForCheckout } from "@/lib/payments/checkout/own-open-order";
import { checkoutSchema } from "@/schemas/checkout";
import { idSchema } from "@/schemas/common/id";
import {
  EXPERT_VIA_COOKIE,
  parseViaToken,
} from "@/lib/referrals/attribution-token-shape";
import { withAmountCurrency } from "@/lib/payments/settlement-currency";

// The preview shares checkout's arithmetic, so it also refuses the inputs checkout
// would: a non-integer or negative amount. Zero is allowed (a free plan previews a zero discount).
const validateDiscountRequestSchema = z
  .object({
    code: z.string().min(1, "Discount code is required"),
    amount: z.number().int().nonnegative().safe().optional(),
    /** The plan's expert, whose take caps the code exactly as checkout does. */
    expertProfileId: idSchema.optional(),
    /** The item being bought; the buyer's own open order for it does not use up the code. */
    checkout: checkoutSchema.optional(),
  })
  .refine((body) => !body.amount || body.expertProfileId, {
    message: "expertProfileId is required to price a discount",
    path: ["expertProfileId"],
  });

interface DiscountCodeResponse {
  valid: boolean;
  code?: string;
  discountType?: DiscountType;
  /** PERCENTAGE: basis points (2100 = 21%); null otherwise. */
  percentBps?: number | null;
  /** FIXED_AMOUNT: paise off; null otherwise. */
  amountPaise?: number | null;
  discountAmount?: number; // Calculated discount amount
  maxDiscountPaise?: number | null;
  message?: string;
  /** Set on a typed refusal, e.g. DISCOUNT_NOT_APPLICABLE. */
  errorCode?: string;
}

/** The platform-funded cap checkout applies to this buyer's order with this expert. */
async function promoCapFor(
  request: NextRequest,
  buyerUserId: string,
  expertProfileId: string,
  listPaise: number,
): Promise<number> {
  const expert = await prisma.expertProfile.findUnique({
    where: { id: expertProfileId },
    select: { id: true, userId: true },
  });
  const attribution = await resolveCheckoutAttribution(prisma, {
    buyerUserId,
    expertProfileId: expert?.id ?? null,
    expertUserId: expert?.userId ?? null,
    viaToken: parseViaToken(request.cookies.get(EXPERT_VIA_COOKIE)?.value),
    orgFunded: false,
    hasDiscountCode: true,
  });
  return platformFundedCapPaise({
    listPaise,
    platformFeeBps: attribution.promoFeeBps,
    gstRegistered: currentGstRegime() === "REGISTERED",
  });
}

/**
 * The limiter's 429 with a `message`, which the discount field shows: without it
 * the field fell back to "Invalid discount code" for a code it never checked.
 */
async function tooManyTries(limited: NextResponse): Promise<NextResponse> {
  const body = (await limited.json()) as { retryAfterSeconds?: number };
  const seconds = body.retryAfterSeconds ?? 60;
  return NextResponse.json(
    {
      ...body,
      valid: false,
      message: `Too many tries. Try again in ${seconds} ${seconds === 1 ? "second" : "seconds"}.`,
    },
    { status: limited.status, headers: limited.headers },
  );
}

/**
 * POST /api/discount-codes/validate
 * Validates a discount code and returns discount details
 */
export async function POST(request: NextRequest) {
  try {
    // Authentication check
    const session = await getSession();
    if (!session?.user) {
      return NextResponse.json(
        { valid: false, message: "Unauthorized" },
        { status: 401 },
      );
    }

    // Rate limit: 10 discount validations per minute per user
    const rl = await applyRateLimit(discountLimiter, session.user.id);
    if (rl) return tooManyTries(rl);

    const parsed = validateDiscountRequestSchema.safeParse(
      await request.json().catch(() => null),
    );
    if (!parsed.success) {
      return NextResponse.json<DiscountCodeResponse>(
        {
          valid: false,
          message:
            parsed.error.issues[0]?.message ?? "Invalid discount request",
        },
        { status: 400 },
      );
    }
    const { code, amount, expertProfileId, checkout } = parsed.data;

    const discountCode = await prisma.discountCode.findUnique({
      where: { code: normalizeDiscountCode(code) },
    });

    if (!discountCode) {
      return NextResponse.json<DiscountCodeResponse>(
        { valid: false, message: "Invalid discount code" },
        { status: 404 },
      );
    }

    // Check if code is active
    if (!discountCode.isActive) {
      return NextResponse.json<DiscountCodeResponse>(
        { valid: false, message: "This discount code is no longer active" },
        { status: 400 },
      );
    }

    // Check if code has expired
    if (discountCode.expiresAt && new Date() > discountCode.expiresAt) {
      return NextResponse.json<DiscountCodeResponse>(
        { valid: false, message: "This discount code has expired" },
        { status: 400 },
      );
    }

    // Check if max uses reached, not counting the buyer's own open order for this item
    const ownUses =
      checkout &&
      discountCode.maxUses !== null &&
      discountCode.currentUses >= discountCode.maxUses
        ? (
            await ownOpenOrderHoldsForCheckout(session.user.id, checkout)
          ).discountCodeIds.filter((id) => id === discountCode.id).length
        : 0;
    if (
      discountCode.maxUses !== null &&
      discountCode.currentUses - ownUses >= discountCode.maxUses
    ) {
      return NextResponse.json<DiscountCodeResponse>(
        {
          valid: false,
          message: "This discount code has reached its maximum uses",
        },
        { status: 400 },
      );
    }

    // Sanity-check stored discount value (guards against bad data created directly in DB)
    if (!isWellFormedDiscount(discountCode)) {
      return NextResponse.json<DiscountCodeResponse>(
        {
          valid: false,
          message: "This discount code has an invalid configuration",
        },
        { status: 400 },
      );
    }

    // One discount arithmetic, shared with checkout, held to the same profitability floor.
    let discountAmount: number | undefined;
    if (amount && amount > 0 && expertProfileId) {
      const cap = await promoCapFor(
        request,
        session.user.id,
        expertProfileId,
        amount,
      );
      // Checkout refuses the same code with DISCOUNT_NOT_APPLICABLE.
      if (cap === 0) {
        return NextResponse.json<DiscountCodeResponse>(
          {
            valid: false,
            errorCode: "DISCOUNT_NOT_APPLICABLE",
            message: "This code can't be used on this expert's sessions.",
          },
          { status: 409 },
        );
      }
      discountAmount = Math.min(
        computeDiscountPaise(amount, {
          discountType: discountCode.discountType,
          percentBps: discountCode.percentBps,
          amountPaise: discountCode.amountPaise,
          maxDiscountPaise: discountCode.maxDiscountPaise,
        }),
        cap,
      );
    }

    return NextResponse.json<DiscountCodeResponse>(
      withAmountCurrency({
        valid: true,
        code: discountCode.code,
        discountType: discountCode.discountType,
        percentBps: discountCode.percentBps,
        amountPaise: discountCode.amountPaise,
        discountAmount,
        maxDiscountPaise: discountCode.maxDiscountPaise,
        message: "Discount code applied successfully",
      }),
    );
  } catch (error) {
    // A set but unusable PLATFORM_GSTIN is a typed 503 (GST_CONFIG_INVALID), not a fault.
    if (isRefusal(error)) {
      return NextResponse.json<DiscountCodeResponse>(
        { valid: false, errorCode: error.code, message: error.userMessage },
        { status: error.httpStatus },
      );
    }
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "payments" } },
    );
    console.error("Error validating discount code:", error);
    return NextResponse.json<DiscountCodeResponse>(
      { valid: false, message: "Failed to validate discount code" },
      { status: 500 },
    );
  }
}
