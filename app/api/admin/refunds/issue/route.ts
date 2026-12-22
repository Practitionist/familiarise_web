import { z } from "zod";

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
import { occurrenceRefundKey } from "@/lib/booking/class-sessions";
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

/**
 * Deterministic in the caller's key, so `Refund.dedupeKey @unique` fires on a
 * second click. A UUID has no colon: never equals `ops:credits:…`.
 */
function issueDedupeKey(body: {
  paymentId: string;
  idempotencyKey: string;
  occurrenceId?: string;
}): string {
  return body.occurrenceId
    ? occurrenceRefundKey(body.occurrenceId, body.paymentId)
    : `ops:${body.idempotencyKey}`;
}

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

/**
 * #1771 K-5 — "Issue refund" and "Ladder override". A full refund (no
 * amount), a partial one, or the cancellation quote at an overridden tier;
 * all through the booking front door under the key `ops:<idempotencyKey>`.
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
      const dedupeKey = issueDedupeKey(body);
      const replay = await assertRefundDoorOpen(
        body.paymentId,
        dedupeKey,
        doorRequest(body),
      );
      if (priced?.replay && !replay) throw new RefundReplayExpiredError();
      const answered = (result: BookingRefundResult) => ({
        target: { kind: "Payment", id: body.paymentId },
        before: { tierOverridePct: body.tierOverridePct ?? null },
        after: { ...result, purpose: body.purpose ?? null },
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
  const replay = await assertRefundDoorOpen(
    body.paymentId,
    issueDedupeKey(body),
    doorRequest(body),
  );
  // A matching replay moves no money: the door answers the stored refund.
  if (replay) return { amountPaise: 0, replay: true };
  if (body.tierOverridePct === undefined) {
    return body.amountPaise ?? refundablePaymentPaise(body.paymentId);
  }
  if (body.amountPaise !== undefined) return 0;
  return (await ladderOverrideAmount(body.paymentId, body.tierOverridePct))
    .amountPaise;
}
