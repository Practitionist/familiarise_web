import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";

import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { quoteBesideRefund } from "@/lib/backoffice/session-refund-charges";
import prisma from "@/lib/prisma";
import { withAmountCurrency } from "@/lib/payments/settlement-currency";

import {
  withOpsAction,
  type PricedRequest,
} from "@/lib/backoffice/ops-action-log";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { assertMoneyOpsBudget } from "@/lib/backoffice/money-limit";
import {
  assertQuoteUnchanged,
  assertSessionRefundable,
  clearedRefundPaise,
  fullRefundAmount,
  issueRefundKeys,
  ladderOverrideAmount,
  refundablePaymentPaise,
  refundInFlightOr,
  refundUnderKeyOr,
} from "@/lib/backoffice/refund-doors";
import {
  assertRefundDoorOpen,
  assertTopUpOfPayment,
  type RefundDoorRequest,
} from "@/lib/backoffice/refund-eligibility";
import {
  refundBookingPayment,
  type BookingRefundResult,
} from "@/lib/payments/operations/booking-refund";
import { RefundReplayExpiredError } from "@/lib/payments/operations/refund";
import {
  assertTypedConfirm,
  typedConfirmShape,
} from "@/lib/backoffice/typed-confirm-door";
import { TYPED_CONFIRM_WORDS, needsTypedConfirm } from "@/lib/ui/typed-confirm";
import {
  refundPurposeSchema,
  type RefundPurposeChoice,
} from "@/schemas/refund-purpose";

/** 400 copy for a missing/malformed `idempotencyKey` (via withOpsAction). */
const KEY_REQUIRED_COPY =
  "idempotencyKey is required and must be a UUID — send the per-dialog key the refund dialog already mints. Without it this door cannot tell a double-click from a second refund, and would mint a fresh one instead, leaving the unique dedupe column inert.";

/** The amount a replay must match; a session key's amount is judged by assertSessionRefundable. */
function replayAmount(body: {
  amountPaise?: number;
  occurrenceId?: string;
}): number | undefined {
  return body.occurrenceId ? undefined : body.amountPaise;
}

/**
 * What a non-replay run sends: the figure its pricing cleared, refused when the same rule
 * prices it differently now. An explicit amount is the writer's to check against the balance.
 */
async function clearedIssueAmount(
  body: { paymentId: string; amountPaise?: number; tierOverridePct?: number },
  priced: PricedRequest | undefined,
): Promise<number | undefined> {
  if (body.amountPaise !== undefined) return body.amountPaise;
  const cleared = clearedRefundPaise(priced);
  if (body.tierOverridePct !== undefined) {
    // An override whose ladder quote has moved since pricing is refused, never re-priced or capped.
    const today = await ladderOverrideAmount(
      body.paymentId,
      body.tierOverridePct,
    );
    assertQuoteUnchanged(cleared, today.amountPaise);
    return cleared;
  }
  assertQuoteUnchanged(cleared, await refundablePaymentPaise(body.paymentId));
  return fullRefundAmount(body.paymentId, cleared);
}

const besideQuerySchema = z.object({
  paymentId: z.uuid(),
  amountPaise: z.coerce.number().int().positive().optional(),
  tierOverridePct: z.coerce.number().min(0).max(100).optional(),
  purpose: refundPurposeSchema.optional(),
});

/** What the refund the dialog is about to send also gives a member for a session past their organisation's limit. */
export async function GET(req: NextRequest) {
  const auth = await requireBackofficeSurface("refunds.manage");
  if (auth.error) return auth.error;
  const query = besideQuerySchema.safeParse(
    Object.fromEntries(req.nextUrl.searchParams),
  );
  if (!query.success) {
    return NextResponse.json({ error: "Invalid refund" }, { status: 400 });
  }
  const { paymentId, purpose } = query.data;
  try {
    const paise = await refundPaiseOf(query.data);
    return NextResponse.json(
      withAmountCurrency(
        await quoteBesideRefund(prisma, paymentId, {
          paise,
          isGoodwill: purpose === "GOODWILL",
        }),
      ),
    );
  } catch (error) {
    if (error instanceof OpsRefusal) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.httpStatus },
      );
    }
    throw error;
  }
}

/**
 * #1771 K-5 — "Issue refund" and "Ladder override". A full refund (no
 * amount), a partial one, or the cancellation quote at an overridden tier;
 * all through the booking front door, under the key `issueRefundKeys` gives.
 */
export const POST = withOpsAction(
  "refunds.manage",
  (body) =>
    body.tierOverridePct === undefined ? "refund.issue" : "refund.override",
  {
    paymentId: z.string().min(1),
    /**
     * Required, never defaulted: `Refund.dedupeKey @unique` collapses a
     * double-click only when the key is caller-minted. One key per dialog.
     */
    idempotencyKey: z
      .string({
        error: KEY_REQUIRED_COPY,
      })
      .uuid(KEY_REQUIRED_COPY),
    amountPaise: z.number().int().positive().optional(),
    tierOverridePct: z.number().min(0).max(100).optional(),
    /** #1834 — a held-seat queue item: the refund carries that session's own key. */
    occurrenceId: z.string().min(1).optional(),
    /** A held top-up's row: the refund records that it pays this top-up (its event key). */
    paysTopUp: z.string().min(1).optional(),
    /** What an amount refunded on a plan is for; required there, refused anywhere else. */
    purpose: refundPurposeSchema.optional(),
    ...typedConfirmShape,
  },
  {
    mode: "gateway",
    target: ({ body }) => ({ kind: "Payment", id: body.paymentId }),
    run: async ({ body, actor, priced }) => {
      if (
        body.amountPaise !== undefined &&
        body.tierOverridePct !== undefined
      ) {
        throw new OpsRefusal(
          "INVALID_BODY",
          "Give an amount or a tier override, not both.",
          400,
        );
      }
      assertTopUpOfPayment(body);
      await assertMoneyOpsBudget(actor.userId);
      const { dedupeKey, paysSession } = await issueRefundKeys(body);
      const replay = await assertRefundDoorOpen(
        body.paymentId,
        dedupeKey,
        doorRequest(body),
      );
      if (priced?.replay && !replay) throw new RefundReplayExpiredError();
      const answered = (result: BookingRefundResult, replayed = !!replay) => ({
        target: { kind: "Payment", id: body.paymentId },
        before: { tierOverridePct: body.tierOverridePct ?? null },
        // A key that already has its refund moves no money: the log row says so.
        after: {
          ...result,
          purpose: body.purpose ?? null,
          ...(replayed ? { replayed } : {}),
        },
        response: { result },
      });
      let amountPaise: number | undefined;
      if (replay) {
        // A replayed override keeps the amount it sent.
        amountPaise =
          body.tierOverridePct === undefined
            ? body.amountPaise
            : replay.amountPaise;
      } else {
        try {
          amountPaise = await clearedIssueAmount(body, priced);
        } catch (err) {
          return answered(
            await refundUnderKeyOr(err, dedupeKey, {
              paymentId: body.paymentId,
              amountPaise: replayAmount(body),
              purpose: body.purpose,
            }),
            true,
          );
        }
      }
      if (body.tierOverridePct !== undefined && (amountPaise ?? 0) <= 0) {
        throw new OpsRefusal(
          "NOTHING_TO_REFUND",
          "At that percentage nothing is owed on this booking.",
        );
      }
      if (body.occurrenceId) {
        await assertSessionRefundable({
          paymentId: body.paymentId,
          occurrenceId: body.occurrenceId,
          dedupeKey,
          amountPaise,
        });
      }
      const result = await refundBookingPayment({
        paymentId: body.paymentId,
        amountPaise,
        reason: `ops refund: ${body.reason}`,
        initiatedByUserId: actor.userId,
        dedupeKey,
        // A partial ops refund is not a cancellation; one that returns the rest ends the seat.
        keepSeatIfPartial: true,
        settlesOwedByHand: true,
        purpose: body.purpose,
        paysTopUp: body.paysTopUp,
        paysSession,
        // A replay, whether pricing or the run saw it, may only answer the stored refund.
        replayOnly: priced?.replay === true || !!replay,
      }).catch((err: unknown) =>
        refundInFlightOr(err, dedupeKey, {
          paymentId: body.paymentId,
          amountPaise,
          purpose: body.purpose,
        }),
      );
      return answered(result);
    },
  },
  {
    stepUp: true,
    // A refund priced at or above the typed-confirm line carries REFUND, refused before any audit row.
    price: async (body) => {
      const priced = await priceIssue(body);
      assertTypedConfirm(
        body.confirm,
        TYPED_CONFIRM_WORDS.refund,
        typeof priced === "number" && needsTypedConfirm(priced),
      );
      return priced;
    },
  },
);

/** The refund as the door checks it. */
const doorRequest = (body: {
  amountPaise?: number;
  tierOverridePct?: number;
  occurrenceId?: string;
  paysTopUp?: string;
  purpose?: RefundPurposeChoice;
}): RefundDoorRequest => ({
  amountPaise: replayAmount(body),
  moneyOnly:
    (body.amountPaise !== undefined || body.tierOverridePct !== undefined) &&
    !body.occurrenceId &&
    !body.paysTopUp,
  purpose: body.purpose,
});

/** What the run may send; a body naming both an amount and an override runs into the door's own refusal. */
async function priceIssue(body: {
  paymentId: string;
  idempotencyKey: string;
  amountPaise?: number;
  tierOverridePct?: number;
  occurrenceId?: string;
  paysTopUp?: string;
  purpose?: RefundPurposeChoice;
}): Promise<number | PricedRequest> {
  // A refund the door would refuse is refused before it is priced.
  const { dedupeKey } = await issueRefundKeys(body);
  const replay = await assertRefundDoorOpen(
    body.paymentId,
    dedupeKey,
    doorRequest(body),
  );
  // A matching replay moves no money: the door answers the stored refund.
  if (replay) return { amountPaise: 0, replay: true };
  if (body.tierOverridePct !== undefined && body.amountPaise !== undefined) {
    return 0;
  }
  return refundPaiseOf(body);
}

/** The amount named, the ladder's at the percentage named, or everything left. */
async function refundPaiseOf(body: {
  paymentId: string;
  amountPaise?: number;
  tierOverridePct?: number;
}): Promise<number> {
  if (body.tierOverridePct === undefined) {
    return body.amountPaise ?? refundablePaymentPaise(body.paymentId);
  }
  return (await ladderOverrideAmount(body.paymentId, body.tierOverridePct))
    .amountPaise;
}
