/**
 * Refund a paid request the consultant declined (#1004).
 *
 * `REJECTED` is legally reachable from `PENDING` and
 * `APPROVED_PENDING_PAYMENT` (lib/booking/transitions.ts), and the
 * direct-checkout flow captures the money BEFORE the request is created — it
 * lands `PENDING` with a `SUCCEEDED` payment already attached. So a consultant
 * declining a direct-checkout booking left the buyer paid-up with nothing to
 * show for it, and no way out: `REJECTED` is not in `CANCELLABLE_FROM`, so the
 * cancel route 409s and the money simply stayed captured.
 *
 * A rejection is the consultant's act and nothing has been delivered, so the
 * policy's consultant-initiated percentage applies to the whole amount — the
 * same rule trials already use when a consultant rejects
 * (`lib/trials/cancellation.ts`).
 *
 * Deliberately never throws: the rejection has already committed by the time
 * this runs and a gateway failure must not roll it back. Failures surface in
 * Sentry and as `failed` on the result.
 *
 * WHO may trigger this is a security property, not a detail: the percentage is
 * 100 and ignores every notice tier, so a buyer able to reach it has a
 * self-service full refund. See the actor guard below.
 *
 * The refund is stamped owed in the reject commit ({@link stampRejectionRefundOwed})
 * under `rejection:<requestId>:<paymentId>`, and the key makes the post-commit
 * drive, a retried drive and the retry sweep one refund between them.
 */

import * as Sentry from "@sentry/nextjs";

import { coverWithGoodwill } from "@/lib/payments/operations/goodwill-cost";
import type { Tx } from "@/lib/prisma";
import { recordSystemErrorSafe } from "@/lib/enterprise/system-events";
import { rejectionRefundReason } from "@/lib/payments/operations/refund-cause";
import { computeRefundPct } from "@/lib/payments/operations/cancellation-policy";
import type { DeclinedRequestFunding } from "@/lib/notifications/refund-wording";
import {
  driveRefundOwed,
  stampOwedOrHeld,
  type OwedRefundAlreadyHeld,
  type RefundOwedMarker,
} from "@/lib/payments/operations/refund-owed";
import {
  fundingRailForIntent,
  isFreeCreditIntent,
  isPriceFreePayment,
  type FundingRail,
} from "@/lib/payments/funding-rail";
import { resolveBookingRefundContext } from "./cancellation-scope";

export type RejectionRefundOutcome = {
  refundPct: number;
  amountRefundedPaise: number;
  /** Set when the refund leg failed; the rejection still stands. */
  failed?: boolean;
  /** Another door's refund was already owed, so this rejection added nothing. */
  alreadyOwed?: OwedRefundAlreadyHeld;
};

/** What a rejection owes, decided in the reject commit; null when nothing was paid. */
export type RejectionRefundPlan = {
  refundPct: number;
  owed: RefundOwedMarker | null;
  alreadyOwed?: OwedRefundAlreadyHeld;
  /** The rail the paid payment refunds on. */
  rail: FundingRail;
  /** Nothing was paid and no credits were spent. */
  priceFree: boolean;
};

/** What the decline notice's money line reads from the reject commit's plan. */
export function declinedFunding(
  plan: RejectionRefundPlan | null,
): DeclinedRequestFunding {
  if (!plan) return null;
  return {
    rail: plan.rail,
    priceFree: plan.priceFree,
    refundDue: Boolean(plan.owed || plan.alreadyOwed),
  };
}

type RejectionArgs = {
  kind: "consultation" | "subscription";
  requestId: string;
  /**
   * Who declined. `LEARNER` must never reach here — the PATCH routes reject
   * it with a 403 — and this is the second lock on that door, not the first.
   */
  actor: "EXPERT" | "PLATFORM" | "LEARNER";
};

/**
 * Quotes the rejection on the reject transaction and stamps the refund owed
 * beside the status move. A consultee actor stamps nothing: the consultant-
 * initiated tier is 100% and ignores notice, so it is never theirs to trigger.
 */
export async function stampRejectionRefundOwed(
  tx: Tx,
  args: RejectionArgs,
): Promise<RejectionRefundPlan | null> {
  if (args.actor === "LEARNER") return null;
  const ctx = await resolveBookingRefundContext(
    args.kind === "consultation"
      ? { consultationId: args.requestId }
      : { mentorshipId: args.requestId },
    undefined,
    tx,
  );
  const paid = ctx.paidPayment;
  if (!paid) return null;
  const refundPct = computeRefundPct(
    ctx.policy,
    // Irrelevant on the consultant-initiated branch, but pass the real value
    // so a future policy that tiers consultant cancellations still works.
    ctx.hoursUntilNextSession ?? -1,
    true,
  );
  const key = `rejection:${args.requestId}:${paid.id}`;
  const reason = rejectionRefundReason(args.kind, refundPct);
  // The credits rail accepts no partial amount, so a credit-funded
  // payment restores whole at a positive tier instead of through the clamp.
  // Integer basis points in BigInt, as cancellation-policy does.
  const amountPaise = isFreeCreditIntent(paid.paymentIntent)
    ? null
    : Math.min(
        Number(
          (BigInt(paid.amountPaise) * BigInt(Math.round(refundPct * 100))) /
            BigInt(10_000),
        ),
        paid.refundablePaise,
      );
  const owed: RefundOwedMarker | null =
    refundPct > 0 && (amountPaise === null || amountPaise > 0)
      ? { paymentId: paid.id, amountPaise, key, reason }
      : null;
  if (args.kind === "subscription") {
    await coverWithGoodwill(tx, {
      paymentId: paid.id,
      owedPaise: Math.floor((paid.amountPaise * refundPct) / 100),
      // A marker without an amount sends the whole balance.
      sendsPaise: owed ? (owed.amountPaise ?? paid.refundablePaise) : 0,
      goodwillPaise: paid.goodwillPaise,
      key,
      reason,
    });
  }
  const alreadyOwed = owed ? await stampOwedOrHeld(tx, owed) : null;
  const funding = {
    rail: fundingRailForIntent(paid.paymentIntent),
    priceFree: isPriceFreePayment(paid),
  };
  // First writer wins: the owed refund already on the payment is the one driven.
  if (alreadyOwed) return { refundPct, owed: null, alreadyOwed, ...funding };
  return { refundPct, owed, ...funding };
}

/**
 * Refund a declined paid request after the reject commit, by driving the
 * marker it stamped. Never throws: a failure is reported and left on the
 * marker for the retry sweep. The buyer is told by the decline notice the
 * reject commit staged and by the refund's own receipt, never from here.
 */
export async function refundRejectedRequest(
  args: RejectionArgs & {
    initiatedByUserId: string;
    plan: RejectionRefundPlan | null;
  },
): Promise<RejectionRefundOutcome | null> {
  if (args.actor === "LEARNER") {
    void recordSystemErrorSafe({
      organizationId: null,
      category: "PAYMENT",
      summary:
        `A consultee-initiated REJECT reached the rejection refund for ` +
        `${args.kind} ${args.requestId}; refusing to refund at the ` +
        `consultant-initiated tier`,
      err: new Error("REJECTION_REFUND_WRONG_ACTOR"),
      context: { kind: args.kind, requestId: args.requestId },
    });
    return null;
  }
  const { plan } = args;
  if (!plan) return null;
  if (!plan.owed) {
    return {
      refundPct: plan.refundPct,
      amountRefundedPaise: 0,
      ...(plan.alreadyOwed ? { alreadyOwed: plan.alreadyOwed } : {}),
    };
  }

  const outcome = await driveRefundOwed(plan.owed, {
    initiatedByUserId: args.initiatedByUserId,
  });
  if (outcome.kind === "refunded" || outcome.kind === "replayed") {
    return {
      refundPct: plan.refundPct,
      amountRefundedPaise: outcome.refund.amountRefundedPaise,
    };
  }
  if (outcome.kind === "settled") {
    return { refundPct: plan.refundPct, amountRefundedPaise: 0 };
  }
  if (outcome.kind === "failed") {
    Sentry.captureException(
      outcome.error instanceof Error
        ? outcome.error
        : new Error(String(outcome.error)),
      {
        tags: { subsystem: "bookings" },
        extra: { kind: args.kind, requestId: args.requestId },
      },
    );
  }
  return { refundPct: 0, amountRefundedPaise: 0, failed: true };
}
