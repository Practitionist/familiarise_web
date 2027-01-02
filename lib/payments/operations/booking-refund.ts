/**
 * Refund ONE booking payment, whatever rail funded it (#1003, #1020).
 *
 * `refundPayment` calls the gateway unconditionally, and an org-funded booking
 * carries a synthetic `org_wallet_` / `org_license_` / `org_invoice_`
 * paymentIntent that no gateway can resolve. So every org-funded 1:1
 * cancellation died on UNKNOWN_GATEWAY in Phase 2 — before the cascade ran —
 * and the caller swallowed it as "refunded 0". Nothing was reversed: the org
 * wallet was never credited back, the invoice accrual never netted down, the
 * program engagement never returned to the cap, the expert's earnings
 * stayed payable and no ledger entry was written.
 *
 * `refundWholeEventPayments` already splits the two rails for class/webinar
 * seats. 1:1 bookings had no equivalent; this is that split.
 *
 *   - GATEWAY / MOCK — real card money, must credit the card, so it keeps
 *     going through `refundPayment` (which owns the two-phase gateway
 *     discipline and its own overage credit-back).
 *   - INTERNAL org-funded — no card was ever charged; the money lives in the
 *     wallet / invoice accrual / license ledger, so it reverses purely
 *     in-ledger through the reversal engine's BOOKING source.
 *
 * #1161 — this IS the universal front door now. The third rail, a booking
 * fully covered by referral credits (`free_` intent, `Payment.amountPaise === 0`),
 * settles here: no gateway leg, and no card money to move — but not nothing.
 * The booking-time posting debited PLATFORM_PROMO for the credit funding and
 * credited the expert/org payables, GST and the platform fee, and
 * ExpertEarnings accrued on the gross, so cancellation mirrors that
 * journal in-ledger (payables debited, earnings netted, PLATFORM_PROMO back
 * to credit), reverses BookingUtilization (a defensive no-op for personal
 * bookings — credits are refused on org-funded checkouts), and restores the
 * credits in full. Callers must stop filtering on `amount > 0` and send every
 * SUCCEEDED payment through.
 */

import { seatJoinedAt } from "@/lib/booking/seat-session";
import { isLiveSession } from "@/lib/booking/misses";
import { refundPaidByMember } from "./member-paid-refund";
import { noticeReason, refundNote, refundNoticeOverride } from "./refund-cause";
import { Prisma, PaymentStatus, RefundStatus } from "@prisma/client";
import { transitionParticipant } from "@/lib/booking/participants";
import { endExtrasOfPaidBackPlan } from "@/lib/booking/extra-session-end";
import { endPaidBackBooking } from "@/lib/booking/paid-back-booking-end";
import { syncExtraSeats } from "@/lib/booking/extra-session-seats";
import { persistRefundRevocationInTx } from "@/lib/stream/revocation-intents";

/**
 * A replayed SUCCEEDED row from before the seat intent was stored is decided once, in its own
 * Serializable transaction, by the replaying request's legacy rule. Any other replay applies nothing.
 */
async function settleLegacySeat(
  input: { keepSeat?: boolean; initiatedByUserId?: string | null },
  refundId: string,
): Promise<SeatDecision> {
  return withSerializableRetry(() =>
    prisma.$transaction(
      (tx) =>
        settleRefundSeatTx(tx, refundId, {
          actorUserId: input.initiatedByUserId,
          fallbackIntent: legacySeatIntent(input.keepSeat),
        }),
      {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        maxWait: 10_000,
        timeout: 15_000,
      },
    ),
  );
}

import prisma, { type Tx } from "@/lib/prisma";
import { withSerializableRetry } from "@/lib/db/serializable-retry";
import {
  restoreCreditsForPaymentUpTo,
  reverseCreditsForPayment,
} from "@/lib/referrals/service";
import { seatLedger } from "@/lib/booking/class-series";
import {
  SESSION_ALREADY_REFUNDED_MESSAGE,
  sessionKeyAlreadyReturned,
} from "@/lib/booking/session-number-refunds";
import { sessionsTotalOf } from "@/lib/booking/entitlement";
import { reverseBookingUtilization } from "@/lib/api/organizations/program-helpers";
import { stampTranchesOnCancel } from "@/lib/booking/mentorship-cycle";
import {
  EXPERT_SEND_SELECT,
  ORG_SEND_SELECT,
} from "@/lib/payments/payouts/unsent-payout";
import type { SessionMiss } from "@/lib/payments/payouts/kept-pay";
import { stopPayoutsForRefundTx } from "@/lib/payments/payouts/payment-hold";
import { sessionMissOf } from "./platform-miss";
import {
  bookTakenAfterFailure,
  recordSpared,
  splitShares,
} from "./share-reversal";
import { recordTdsReversal } from "@/lib/payments/tax/tds-service";
import { postLedgerTxn, type Posting } from "@/lib/payments/ledger/post";
import { refundReversalBasis } from "@/lib/payments/ledger/refund-reversal-basis";
import { mintConsumerCreditNote } from "@/lib/payments/billing/consumer-invoice";
import {
  GST_CUTOFF_SELECT,
  isPastConsumerGstCutoff,
} from "@/lib/payments/billing/supply-date";
import {
  attemptTrigger,
  notifyRefundProcessed,
  type StagedTrigger,
} from "@/lib/novu";
import { notificationScope } from "@/lib/novu/workflows";
import { getAppUrl } from "@/lib/url";
import { goHref } from "@/lib/dashboard/go";
import {
  EMAIL_BUDGET_MS,
  MONEY_EMAIL_TYPES,
  prepareRefundProcessedEmail,
  stageRefundProcessedEmail,
} from "@/lib/email";
import {
  attemptStaged as attemptStagedEmails,
  type StagedRecipientEmail,
} from "@/lib/email/send-to-recipients";
import type { PreparedSpecEmails } from "@/lib/email/senders/shared";
import { applyReversal, clawBackCompletedOrgPayout } from "./reversal-engine";
import {
  accumulatePaidExpertClawback,
  applyPaidExpertClawbacks,
  type PendingExpertClawback,
} from "@/lib/payments/payouts/paid-expert-clawback";
import {
  findDedupedRefund,
  isDedupeKeyConflict,
  RefundReplayExpiredError,
  RefundValidationError,
  refundPayment,
  type RefundInput,
} from "./refund";
import {
  legacySeatIntent,
  refundedSeat,
  seatIntentOf,
  settleRefundSeatTx,
  type SeatDecision,
} from "./refund-seat";
// Late-bound cycle: refund-owed drives its markers through this module.
import {
  claimOwedMarker,
  refuseIfOwedAlreadySent,
  settleOwedByHand,
  settlesOwed,
  type OwedMarkerInput,
} from "./refund-owed";
import {
  refundMetadataSchema,
  type HandSettledOwed,
} from "@/schemas/refund-metadata";
import { paysSessionTx, paysTopUpsTx } from "./top-up-attribution";
import { releaseCreditReturnHoldTx } from "./partial-credit";

import {
  applyCappedEarningReversal,
  applyCappedOrgEarningReversal,
} from "@/lib/payments/payouts/earning-reversal-cas";
import {
  type FundingRail,
  isFreeCreditIntent,
  isInternalFundedIntent,
  isPriceFreePayment,
  REFUND_RETURNED_TO,
} from "@/lib/payments/funding-rail";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";

/**
 * #1589 N-P0-01 — the payer's notice for a refund that never touches the
 * gateway. Gateway refunds are told by the `refund.processed` webhook; the
 * INTERNAL and CREDITS rails settle in one transaction and told nobody. The
 * bell and the receipt are staged inside that transaction (same rows the
 * webhook stages) and attempted after commit; the outbox's deterministic
 * `transactionId` (lib/novu/outbox.ts) is what makes a re-drive safe.
 */
type StagedRefundNotice = {
  bell: StagedTrigger | null;
  emails: StagedRecipientEmail[];
};

function refundReceiptArgs(
  payment: { id: string; userId: string },
  amountPaise: number,
  rail: FundingRail,
  reason: string | null | undefined,
  bookingOver?: boolean,
) {
  return {
    userId: payment.userId,
    paymentId: payment.id,
    amountPaise,
    currency: SETTLEMENT_CURRENCY,
    rail,
    reason,
    bookingOver,
  };
}

async function stageRefundNotice(
  tx: Tx,
  refundRowId: string,
  payment: {
    id: string;
    userId: string;
    organizationId: string | null;
  },
  amountPaise: number,
  rail: FundingRail,
  reason: string | null | undefined,
  bookingOver: boolean,
  receipt?: PreparedSpecEmails | null,
): Promise<StagedRefundNotice> {
  const bell = await notifyRefundProcessed(
    payment.userId,
    {
      ...notificationScope(payment.organizationId),
      refundRowId,
      amount: amountPaise,
      currency: SETTLEMENT_CURRENCY,
      note: refundNote(reason, amountPaise, bookingOver),
      returnedTo: REFUND_RETURNED_TO[rail],
      // #1527 — the recipient is always the payer.
      dashboardUrl: `${getAppUrl()}${goHref("client", "payments")}`,
    },
    {
      tx,
      entityRef: `payment:${payment.id}`,
      required: refundNoticeOverride(reason, payment.userId),
    },
  );
  const emails = await stageRefundProcessedEmail(
    tx,
    refundReceiptArgs(payment, amountPaise, rail, reason, bookingOver),
    // The receipt rendered ahead does not know the refund ended the booking.
    bookingOver ? null : receipt,
  );
  return { bell: bell?.staged ?? null, emails };
}

/** Post-commit half: never inside the Serializable callback. */
async function attemptRefundNotice(
  staged: StagedRefundNotice | null,
): Promise<void> {
  if (!staged) return;
  await Promise.allSettled([
    ...(staged.bell ? [attemptTrigger(staged.bell)] : []),
    attemptStagedEmails(
      staged.emails,
      MONEY_EMAIL_TYPES.REFUND_PROCESSED,
      EMAIL_BUDGET_MS.REQUEST,
    ),
  ]);
}

export type BookingRefundResult = {
  refundId: string;
  amountRefundedPaise: number;
  /** Which rail actually returned the money (CREDITS = referral restoration). */
  rail: FundingRail;
  /** Present when the gateway returned a settlement status ("SUCCEEDED" | "PENDING"). */
  status?: "SUCCEEDED" | "PENDING";
  /** The owed refund this hand refund settled and cleared. */
  settledOwed?: HandSettledOwed;
  /** The key already had its refund, which this answers: the call moved no money. */
  replayed?: true;
};

export async function refundBookingPayment(
  input: Parameters<typeof refundBookingPaymentOnRail>[0],
): Promise<BookingRefundResult> {
  const outcome = await refundBookingPaymentOnRail(input);
  if (!outcome.revocation) return outcome.result;
  // After commit: the refunded seat loses the chat and call access the join gate no longer grants.
  const { revokeRefundedSeatAccess } =
    await import("@/lib/stream/access-revocation");
  await revokeRefundedSeatAccess(
    {
      refundId: outcome.result.refundId,
      payerUserId: outcome.revocation.payerUserId,
    },
    outcome.revocation.generation,
  );
  return outcome.result;
}

/** The rail's result, and the seat access this call ended for the payer, if any. */
type RailOutcome = {
  result: BookingRefundResult;
  /** The revocation intent the ending transaction wrote; null has the drive persist it first. */
  revocation: { payerUserId: string; generation: Date | null } | null;
};

async function refundBookingPaymentOnRail(
  request: {
    paymentId: string;
    /** Defaults to the full remaining refundable balance. */
    amountPaise?: number;
    reason: string;
    initiatedByUserId?: string | null;
    /** #1780 — one refund per key on every rail; a repeat returns the first. */
    dedupeKey?: string;
    /** Sent to the gateway rail only; see `RefundInput.gatewayReceipt`. */
    gatewayReceipt?: string;
    /** See `RefundInput.failureReportedByCaller`. */
    failureReportedByCaller?: boolean;
    supportRecommendationId?: string;
    /**
     * #1780 row 4 — a per-session refund (a missed class session) leaves the
     * seat live; every other refund marks the funded seat REFUNDED.
     */
    keepSeat?: boolean;
    /** The seat stays live while any of the payment is still refundable once this refund settles, amount named or not. */
    keepSeatIfPartial?: boolean;
    /** Answer only the refund already stored under `dedupeKey`, never a fresh one. */
    replayOnly?: boolean;
    /** See `RefundInput.assertInTx`; every rail asks it. */
    assertInTx?: RefundInput["assertInTx"];
  } & OwedMarkerInput,
): Promise<RailOutcome> {
  // #781 §B — soft-deleted financial rows are retired; never refund them.
  const payment = await prisma.payment.findUnique({
    relationLoadStrategy: "join",
    where: { id: request.paymentId, deletedAt: null },
    select: {
      refunds: {
        where: {
          status: { in: [RefundStatus.SUCCEEDED, RefundStatus.PENDING] },
        },
        select: { dedupeKey: true },
      },
      paymentIntent: true,
      refundOwedKey: true,
      userId: true,
      amountPaise: true,
    },
  });
  if (!payment) {
    throw new RefundValidationError(
      `Payment ${request.paymentId} not found`,
      "PAYMENT_NOT_FOUND",
    );
  }
  const input = settlesOwed(request)
    ? {
        ...request,
        sentBefore: payment.refunds.flatMap((r) => r.dedupeKey ?? []),
      }
    : request;
  if (settlesOwed(input))
    await refuseIfOwedAlreadySent(input.paymentId, payment.refundOwedKey);
  // A replayed key matched this payment (findDedupedRefund), so its payer is this payment's.
  const endedFor = (generation: Date | null | undefined) =>
    generation ? { payerUserId: payment.userId, generation } : null;

  if (isFreeCreditIntent(payment.paymentIntent)) {
    // The credits rail restores in full or not at all — honouring a partial
    // amount would silently over-restore, then block the remainder forever
    // behind its own ALREADY_FULLY_REFUNDED claim (#1161).
    if (input.amountPaise !== undefined) {
      throw new RefundValidationError(
        `Payment ${input.paymentId} is credit-funded; the credits rail accepts no amount`,
        "INVALID_AMOUNT",
      );
    }
    if (input.keepSeat === true) {
      throw new RefundValidationError(
        `Payment ${input.paymentId} is credit-funded; returning it ends the booking, so the seat cannot be kept`,
        "INVALID_AMOUNT",
      );
    }
    // The credits rail always returns everything and stamps the seat REFUNDED in its transaction, so a replay ends it too.
    let generation = null as Date | null;
    const keyed = await withDedupe(input, "CREDITS", async () => {
      const credits = await refundFreeCreditPayment(input);
      generation = credits.intentGeneration;
      return credits.result;
    });
    return {
      result: keyed.result,
      revocation: { payerUserId: payment.userId, generation },
    };
  }

  if (!isInternalFundedIntent(payment.paymentIntent)) {
    // A settle in this call decided the seat in its transaction; a PENDING refund's settle decides later.
    const r = await refundPayment({ ...input, bookingSeat: true });
    const legacy = r.legacySeat
      ? await settleLegacySeat(input, r.refundId)
      : null;
    return {
      result: {
        refundId: r.refundId,
        amountRefundedPaise: r.amountRefundedPaise,
        rail: "GATEWAY",
        ...(r.status ? { status: r.status } : {}),
        ...(r.settledOwed ? { settledOwed: r.settledOwed } : {}),
        ...(r.replayed ? { replayed: r.replayed } : {}),
      },
      revocation: endedFor(
        r.revocationGeneration ?? legacy?.revocationGeneration,
      ),
    };
  }

  if (payment.amountPaise === 0) {
    const back = await refundPaidByMember(input);
    if (back) {
      return {
        result: {
          refundId: back.refundId,
          amountRefundedPaise: back.memberPaise,
          // It goes to the card the member paid with, once their own payment's refund is sent.
          rail: "GATEWAY",
          status: back.status,
          ...(back.settledOwed ? { settledOwed: back.settledOwed } : {}),
          ...(back.replayed ? { replayed: back.replayed } : {}),
        },
        revocation: endedFor(back.seat?.revocationGeneration),
      };
    }
  }

  let decided = null as SeatDecision | null;
  const keyed = await withDedupe(input, "INTERNAL", async () => {
    const internal = await refundInternalFundedPayment(input);
    decided = internal.seat;
    return internal.result;
  });
  // A key already spent answers without the transaction; only a legacy row is decided now.
  const legacy = keyed.legacySeat
    ? await settleLegacySeat(input, keyed.result.refundId)
    : null;
  return {
    result: keyed.result,
    revocation: endedFor(
      decided?.revocationGeneration ?? legacy?.revocationGeneration,
    ),
  };
}

/**
 * #1780 — the in-ledger rails honour the same key as the gateway rail: a key
 * already spent on this payment (and amount) answers with its refund, and a
 * lost unique race is that answer.
 */
async function withDedupe(
  input: {
    paymentId: string;
    amountPaise?: number;
    /** A credit return's sessions: a replay must name the same count. */
    sessions?: number;
    dedupeKey?: string;
    replayOnly?: boolean;
  },
  rail: FundingRail,
  run: () => Promise<BookingRefundResult>,
): Promise<{
  result: BookingRefundResult;
  /** A replayed SUCCEEDED row from before the seat intent was stored, with no decision. */
  legacySeat?: true;
}> {
  const ran = async () => ({ result: await run() });
  if (!input.dedupeKey && !input.replayOnly) return ran();
  const answered = async () => {
    const prior = await findDedupedRefund(input.dedupeKey, input);
    return prior
      ? {
          result: {
            refundId: prior.refundId,
            amountRefundedPaise: prior.amountRefundedPaise,
            rail,
            ...(prior.status ? { status: prior.status } : {}),
            replayed: true as const,
          },
          ...(prior.legacySeat ? { legacySeat: true as const } : {}),
        }
      : null;
  };
  const prior = await answered();
  if (prior) return prior;
  if (input.replayOnly) throw new RefundReplayExpiredError();
  try {
    return await ran();
  } catch (err) {
    const winner = isDedupeKeyConflict(err) ? await answered() : null;
    if (winner) return winner;
    throw err;
  }
}

/**
 * #1161 — restore the referral credits behind a fully-credit-funded booking.
 *
 * There is no card money to move: `Payment.amountPaise` is 0 and the value lives in
 * the consumed `ReferralCreditUsage` rows. But the booking was not free — the
 * booking-time posting debited PLATFORM_PROMO and credited the payables, and
 * ExpertEarnings accrued on the gross. So alongside the credit restoration
 * this runs the same in-ledger reversal the org rail gets, minus the gateway
 * phases. A zero-amount Refund row is minted so the cancellation leaves the
 * same audit shape as every other rail, and its existence doubles as the
 * idempotency claim — a second cancellation of the same booking restores
 * nothing twice.
 */
async function refundFreeCreditPayment(
  input: {
    paymentId: string;
    reason: string;
    initiatedByUserId?: string | null;
    dedupeKey?: string;
    supportRecommendationId?: string;
    assertInTx?: RefundInput["assertInTx"];
  } & OwedMarkerInput,
): Promise<{ result: BookingRefundResult; intentGeneration: Date }> {
  const payment = await prisma.payment.findUnique({
    where: { id: input.paymentId, deletedAt: null },
    select: {
      id: true,
      userId: true,
      appointmentId: true,
      organizationId: true,
      paymentStatus: true,
      paymentGateway: true,
      paymentIntent: true,
      amountPaise: true,
      originalAmountPaise: true,
    },
  });
  if (!payment) {
    throw new RefundValidationError(
      `Payment ${input.paymentId} not found`,
      "PAYMENT_NOT_FOUND",
    );
  }
  if (payment.paymentStatus !== PaymentStatus.SUCCEEDED) {
    throw new RefundValidationError(
      `Payment ${input.paymentId} is not SUCCEEDED (status=${payment.paymentStatus}); cannot refund`,
      "PAYMENT_NOT_SUCCEEDED",
    );
  }
  // A price-free seat paid nothing and spent no credit: a refund would only revoke it.
  if (
    isPriceFreePayment({
      paymentIntent: payment.paymentIntent,
      amountPaise: Number(payment.amountPaise),
      listPricePaise: Number(payment.originalAmountPaise),
    })
  ) {
    throw new RefundValidationError(
      `Payment ${payment.id} is a price-free seat; there is nothing to refund`,
      "PRICE_FREE_PAYMENT",
    );
  }

  // Staged inside the tx, attempted after it; a retried attempt re-stages.
  let notice: StagedRefundNotice | null = null;
  const result = await withSerializableRetry(() =>
    prisma.$transaction(
      async (tx) => {
        await input.assertInTx?.(tx);
        const existing = await tx.refund.findFirst({
          where: {
            paymentId: payment.id,
            status: { in: [RefundStatus.SUCCEEDED, RefundStatus.PENDING] },
          },
          select: { id: true },
        });
        if (existing) {
          throw new RefundValidationError(
            `Payment ${payment.id} already has its credit restoration`,
            "ALREADY_FULLY_REFUNDED",
          );
        }
        // Credit spent and all of it already back: nothing is left to restore.
        // No usage at all is a 100% discount, whose journal still reverses here.
        const usages = await tx.referralCreditUsage.aggregate({
          where: { paymentId: payment.id },
          _sum: { amountPaise: true },
          _count: { _all: true },
        });
        if (
          usages._count._all > 0 &&
          Number(usages._sum.amountPaise ?? 0) <= 0
        ) {
          throw new RefundValidationError(
            `Payment ${payment.id} has no credit left to restore`,
            "ALREADY_FULLY_REFUNDED",
          );
        }
        const settledOwed = await claimOwedMarker(tx, payment.id, input, {
          kind: "whole",
        });

        const refundRow = await tx.refund.create({
          data: {
            paymentId: payment.id,
            amountPaise: 0,
            reason: input.reason,
            status: RefundStatus.SUCCEEDED,
            // The whole restoration stamps the seat REFUNDED below, in this transaction.
            endsSeat: true,
            // Random v4, not newId(): a unique placeholder for the gateway reference.
            refundId: `credits_${globalThis.crypto.randomUUID()}`,
            dedupeKey: input.dedupeKey ?? null,
            ...(input.supportRecommendationId
              ? {
                  supportRecommendation: {
                    connect: { id: input.supportRecommendationId },
                  },
                }
              : {}),
            paymentGateway: payment.paymentGateway,
            metadata: {
              initiatedByUserId: input.initiatedByUserId ?? null,
              source: "free-credit",
              ...(settledOwed ? { settledOwed } : {}),
            } as Prisma.InputJsonValue,
          },
        });

        // No amounts → full restoration of every usage row on the payment.
        const restoredPaise = await reverseCreditsForPayment(
          payment.id,
          tx,
          undefined,
          undefined,
          refundRow.id,
        );

        // #1003 convention (mirrors cancelPendingCheckout): utilization is
        // debited at checkout before capture, so release it here. A no-op for
        // personal bookings, which have no utilization row — referral credits
        // are refused on org-funded checkouts, so a free_ payment can only be
        // personal.
        await reverseBookingUtilization(tx, {
          paymentId: payment.id,
          reason: input.reason,
        });

        // Mirror the booking-time PLATFORM_PROMO journal: net the payables'
        // source rows and counter-post the funding. Same tx as the Refund row,
        // so a failed posting rolls the whole restoration back atomically.
        await reverseFreeCreditSettlement(tx, {
          paymentId: payment.id,
          refundId: refundRow.id,
          initiatedByUserId: input.initiatedByUserId ?? null,
          reason: input.reason,
          miss: await sessionMissOf(tx, payment.id, input.dedupeKey),
        });
        await releaseCreditReturnHoldTx(
          tx,
          payment.id,
          input.initiatedByUserId ?? null,
        );

        await transitionParticipant(
          tx,
          { paymentId: payment.id },
          "REFUNDED",
          refundedSeat(input.initiatedByUserId),
        );
        let bookingOver = false;
        if (payment.appointmentId) {
          await syncExtraSeats(tx, payment.appointmentId);
          const ending = {
            at: new Date(),
            actorUserId: input.initiatedByUserId,
          };
          await endExtrasOfPaidBackPlan(tx, payment.appointmentId, ending);
          bookingOver = await endPaidBackBooking(
            tx,
            payment.appointmentId,
            ending,
          );
        }
        const intentGeneration = await persistRefundRevocationInTx(tx, {
          refundId: refundRow.id,
          payerUserId: payment.userId,
        });
        // The Refund row is ₹0; the value that came back is the restored credit.
        notice = await stageRefundNotice(
          tx,
          refundRow.id,
          payment,
          restoredPaise,
          "CREDITS",
          noticeReason(settledOwed, input.reason),
          bookingOver,
        );
        return {
          result: {
            refundId: refundRow.id,
            amountRefundedPaise: 0,
            rail: "CREDITS" as const,
            ...(settledOwed ? { settledOwed } : {}),
          },
          intentGeneration,
        };
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        maxWait: 10_000,
        timeout: 15_000,
      },
    ),
  );
  await attemptRefundNotice(notice);
  return result;
}

/**
 * return N sessions of a credit-funded class seat or mentorship.
 * The credits rail restores whole or not at all, so an ops partial return is
 * its own door: N × the booking's credit unit (capped at what is still
 * consumed), a ₹0 Refund row under the caller's key, and the booking journal
 * reversed pro rata, so delivered sessions keep their earnings. A later whole
 * restoration is refused (the row exists); further returns come back here.
 * The return that leaves no credit consumed is a whole restoration: its row is
 * marked `free-credit` and it ends the seat as the credits rail does.
 */
export async function restoreSessionCredits(input: {
  paymentId: string;
  sessions: number;
  reason: string;
  initiatedByUserId: string | null;
  dedupeKey: string;
}): Promise<BookingRefundResult & { restoredPaise: number }> {
  if (!Number.isInteger(input.sessions) || input.sessions < 1) {
    throw new RefundValidationError(
      "Return at least one whole session",
      "INVALID_AMOUNT",
    );
  }
  const payment = await prisma.payment.findUnique({
    where: { id: input.paymentId, deletedAt: null },
    select: {
      id: true,
      userId: true,
      organizationId: true,
      paymentStatus: true,
      paymentGateway: true,
      paymentIntent: true,
      createdAt: true,
      appointmentId: true,
      appointment: { select: { classId: true, mentorshipId: true } },
      refundOwedKey: true,
    },
  });
  if (
    !payment?.appointmentId ||
    (!payment.appointment?.classId && !payment.appointment?.mentorshipId)
  ) {
    throw new RefundValidationError(
      "This payment is not for a class seat or a mentorship, so it has no session credits to restore.",
      "NOT_SESSION_CREDIT",
      { paymentId: input.paymentId },
    );
  }
  const isMentorship = !payment.appointment.classId;
  await refuseIfOwedAlreadySent(payment.id, payment.refundOwedKey);
  if (!isFreeCreditIntent(payment.paymentIntent)) {
    throw new RefundValidationError(
      "This payment was not made with credits. Refund an amount instead.",
      "NOT_CREDIT_FUNDED",
      { paymentId: input.paymentId },
    );
  }
  if (payment.paymentStatus !== PaymentStatus.SUCCEEDED) {
    throw new RefundValidationError(
      "This payment was never completed, so there is nothing to restore.",
      "PAYMENT_NOT_SUCCEEDED",
      { paymentId: input.paymentId, paymentStatus: payment.paymentStatus },
    );
  }
  const appointmentId = payment.appointmentId;
  let restoredPaise = 0;
  let notice: StagedRefundNotice | null = null;
  let createdRefundId = null as string | null;
  let revocationGeneration = null as Date | null;
  const { result } = await withDedupe(input, "CREDITS", () =>
    withSerializableRetry(() =>
      prisma.$transaction(
        async (tx) => {
          // A retried attempt starts clean: nothing of a rolled-back one survives.
          restoredPaise = 0;
          notice = null;
          createdRefundId = null;
          revocationGeneration = null;
          const usages = await tx.referralCreditUsage.findMany({
            where: { paymentId: payment.id },
            select: { amountPaise: true, originalAmountPaise: true },
          });
          const creditValue = usages.reduce(
            (s, u) => s + u.originalAmountPaise,
            0,
          );
          const stillUsed = usages.reduce((s, u) => s + u.amountPaise, 0);
          if (creditValue <= 0 || stillUsed <= 0) {
            throw new RefundValidationError(
              `Payment ${payment.id} has no credit left to return`,
              "ALREADY_FULLY_REFUNDED",
            );
          }
          const bounds = isMentorship
            ? await mentorshipCreditBounds(tx, appointmentId, creditValue)
            : await classSeatCreditBounds(
                tx,
                payment,
                appointmentId,
                creditValue,
              );
          const { seatLive } = bounds;
          const asked = returnablePaise(payment.id, bounds, input.sessions, {
            creditValue,
            stillUsed,
          });
          const refundRow = await tx.refund.create({
            data: {
              paymentId: payment.id,
              amountPaise: 0,
              reason: input.reason,
              status: RefundStatus.SUCCEEDED,
              // Random v4, not newId(): a unique placeholder for the gateway reference.
              refundId: `credits_${globalThis.crypto.randomUUID()}`,
              dedupeKey: input.dedupeKey,
              paymentGateway: payment.paymentGateway,
              metadata: {
                initiatedByUserId: input.initiatedByUserId,
                source: "free-credit-partial",
                sessions: input.sessions,
              } as Prisma.InputJsonValue,
            },
          });
          restoredPaise = await restoreCreditsForPaymentUpTo(
            payment.id,
            tx,
            Math.min(asked, stillUsed),
            refundRow.id,
          );
          if (restoredPaise <= 0) {
            throw new RefundValidationError(
              `The credit behind payment ${payment.id} has expired`,
              "CREDIT_EXPIRED",
            );
          }
          // Whole once no usage row of the payment is still consumed, read after this return wrote them.
          const completes =
            (await tx.referralCreditUsage.count({
              where: { paymentId: payment.id, amountPaise: { gt: 0 } },
            })) === 0;
          // Only operators return session credits, so this settles the owed refund by hand.
          const settledOwed = await settleOwedByHand(tx, payment.id, {
            kind: completes ? "whole" : "credits-part",
          });
          // Kept on the row, so a keyed replay answers the real amount and the seat decision.
          const decided = await tx.refund.updateMany({
            where: {
              id: refundRow.id,
              status: RefundStatus.SUCCEEDED,
              endsSeat: null,
            },
            data: {
              endsSeat: completes,
              metadata: {
                initiatedByUserId: input.initiatedByUserId,
                source: completes ? "free-credit" : "free-credit-partial",
                sessions: input.sessions,
                restoredPaise,
                ...(settledOwed ? { settledOwed } : {}),
              } as Prisma.InputJsonValue,
            },
          });
          if (decided.count !== 1) {
            throw new Error(
              `Refund ${refundRow.id} changed while its seat was decided`,
            );
          }
          createdRefundId = refundRow.id;
          await reverseFreeCreditSettlement(tx, {
            paymentId: payment.id,
            refundId: refundRow.id,
            initiatedByUserId: input.initiatedByUserId,
            reason: input.reason,
            share: {
              before: creditValue - stillUsed,
              after: creditValue - stillUsed + restoredPaise,
              den: creditValue,
            },
            completes,
          });
          await releaseCreditReturnHoldTx(
            tx,
            payment.id,
            input.initiatedByUserId,
          );
          let bookingOver = false;
          if (completes) {
            await transitionParticipant(
              tx,
              { paymentId: payment.id },
              "REFUNDED",
              refundedSeat(input.initiatedByUserId),
            );
            await syncExtraSeats(tx, appointmentId);
            const ending = {
              at: new Date(),
              actorUserId: input.initiatedByUserId,
            };
            await endExtrasOfPaidBackPlan(tx, appointmentId, ending);
            bookingOver = await endPaidBackBooking(tx, appointmentId, ending);
            revocationGeneration = await persistRefundRevocationInTx(tx, {
              refundId: refundRow.id,
              payerUserId: payment.userId,
            });
          }
          // An ended plan's tranches waited unheld for this return; what the
          // reversal left of them starts its hold in the same commit.
          if (isMentorship && !seatLive) {
            await stampTranchesOnCancel(tx, {
              paymentId: payment.id,
              now: new Date(),
            });
          }
          notice = await stageRefundNotice(
            tx,
            refundRow.id,
            payment,
            restoredPaise,
            "CREDITS",
            noticeReason(settledOwed, input.reason),
            bookingOver,
          );
          return {
            refundId: refundRow.id,
            amountRefundedPaise: 0,
            rail: "CREDITS" as const,
            ...(settledOwed ? { settledOwed } : {}),
          };
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
          maxWait: 10_000,
          timeout: 15_000,
        },
      ),
    ),
  );
  if (result.refundId !== createdRefundId) {
    // A replay (or a lost key race): the first attempt's row is the answer.
    return { ...result, restoredPaise: await restoredOn(result.refundId) };
  }
  await attemptRefundNotice(notice);
  if (revocationGeneration) {
    // After commit, as the credits rail's door does: the seat loses chat and call access.
    const { revokeRefundedSeatAccess } =
      await import("@/lib/stream/access-revocation");
    await revokeRefundedSeatAccess(
      { refundId: result.refundId, payerUserId: payment.userId },
      revocationGeneration,
    );
  }
  return { ...result, restoredPaise };
}

/** A class seat: its own unit, and what it may get back live or released. */
async function classSeatCreditBounds(
  tx: Tx,
  payment: { id: string; createdAt: Date },
  appointmentId: string,
  creditValue: number,
) {
  const seat = await tx.appointmentParticipant.findFirst({
    where: { paymentId: payment.id },
    select: {
      createdAt: true,
      holdStartedAt: true,
      status: true,
      sessionsSold: true,
    },
  });
  const joinedAt = seat ? seatJoinedAt(seat, payment) : payment.createdAt;
  const ledger = await seatLedger(
    tx,
    {
      appointmentId,
      createdAt: joinedAt,
      sessionsSold: seat?.sessionsSold ?? [],
    },
    creditValue,
  );
  const seatLive = !!seat && !["CANCELLED", "REFUNDED"].includes(seat.status);
  const eligiblePaise = seatLive
    ? (await missedUnmadeSessions(tx, appointmentId, seat.sessionsSold)).reduce(
        (sum, ordinal) => sum + (ledger.prices.get(ordinal) ?? 0),
        0,
      )
    : ledger.undeliveredPaise;
  return {
    unitPaise: Number(ledger.unitPaise),
    eligiblePaise,
    seatLive,
  };
}

/**
 * A mentorship: the unit is the credit over the plan's sessions, and only a
 * plan that ended (cancelled or run out) gets its undelivered sessions back.
 */
async function mentorshipCreditBounds(
  tx: Tx,
  appointmentId: string,
  creditValue: number,
) {
  const row = await tx.appointment.findUnique({
    where: { id: appointmentId },
    select: {
      mentorship: {
        select: {
          status: true,
          sessionsTotal: true,
          mentorshipPlan: { select: { totalSessions: true } },
        },
      },
    },
  });
  const delivered = await tx.appointmentOccurrence.count({
    where: {
      appointmentId,
      deletedAt: null,
      completionStatus: { in: ["COMPLETED", "UNVERIFIED"] },
    },
  });
  const total = row?.mentorship ? sessionsTotalOf(row.mentorship) : 0;
  const status = row?.mentorship?.status;
  const seatLive = status !== "CANCELLED" && status !== "COMPLETED";
  const unitPaise = Math.floor(creditValue / Math.max(total, 1));
  const eligible = seatLive ? 0 : Math.max(0, total - delivered);
  return {
    unitPaise,
    // With none delivered the whole credit comes back, the unit's rounding remainder included.
    eligiblePaise: eligible === total ? creditValue : unitPaise * eligible,
    seatLive,
  };
}

const RESTORED_PAISE = refundMetadataSchema.pick({ restoredPaise: true });

async function restoredOn(refundId: string): Promise<number> {
  const row = await prisma.refund.findUnique({
    where: { id: refundId },
    select: { metadata: true },
  });
  const parsed = RESTORED_PAISE.safeParse(row?.metadata);
  return (parsed.success && parsed.data.restoredPaise) || 0;
}

/**
 * #1771 owner decision — sessions a live seat may get credit back for: ones
 * it held that the host cancelled, with no live make-up and not yet settled.
 */
async function missedUnmadeSessions(
  tx: Tx,
  appointmentId: string,
  sessionsSold: readonly number[],
): Promise<number[]> {
  const rows = await tx.appointmentOccurrence.findMany({
    where: { appointmentId, isTentative: false, deletedAt: null },
    select: {
      id: true,
      ordinal: true,
      startsAt: true,
      completionStatus: true,
      hostCancelledAt: true,
      voidedAt: true,
      seatsSettledAt: true,
    },
  });
  return sessionsSold.filter(
    (ordinal) =>
      // #1569 — a voided session is a miss exactly like a host cancel.
      rows.some(
        (o) =>
          o.ordinal === ordinal &&
          (o.hostCancelledAt || o.voidedAt) &&
          !o.seatsSettledAt,
      ) && !rows.some((m) => m.ordinal === ordinal && isLiveSession(m)),
  );
}

/**
 * What an ops return of `sessions` gives back, bounded: a live seat
 * by its missed, unmade sessions; a released seat by every undelivered one.
 * Less what came back. A return that leaves less than one more session gives
 * that rounding remainder back too.
 */
function returnablePaise(
  paymentId: string,
  bounds: {
    unitPaise: number;
    eligiblePaise: number;
    seatLive: boolean;
  },
  sessions: number,
  credit: { creditValue: number; stillUsed: number },
): number {
  const { unitPaise: unit, eligiblePaise, seatLive } = bounds;
  if (unit <= 0) {
    throw new RefundValidationError(
      `Payment ${paymentId} holds no session to return`,
      "NOTHING_TO_RETURN",
    );
  }
  const owed = eligiblePaise - (credit.creditValue - credit.stillUsed);
  const asked = unit * sessions;
  if (asked > owed) {
    const max = Math.max(0, Math.floor(owed / unit));
    const which = seatLive
      ? "missed sessions that were not made up"
      : "undelivered sessions";
    throw new RefundValidationError(
      `While this seat is ${seatLive ? "live" : "released"}, credit comes back only for ${which}: at most ${max} more`,
      "AMOUNT_EXCEEDS_REFUNDABLE",
    );
  }
  return owed - asked < unit ? owed : asked;
}

/**
 * In-ledger settlement of a fully-credit-funded cancellation (#1161).
 *
 * `applyRefundCascade` cannot serve this payment: its proportional machinery
 * divides by `Payment.amountPaise`, which is 0 here (its zero-amount branch exists
 * precisely to short-circuit that, and only releases utilization). So this is
 * the ratio-1 special case, shaped like the cascade's Step 9 and mirroring —
 * leg for leg — how the credit funding was originally booked
 * (earnings-service.ts): the journal debited PLATFORM_PROMO for the
 * REFERRAL_CREDIT legs (or DISCOUNT on legacy rows without legs) and credited
 * EXPERT_PAYABLE per party, ORG_PAYABLE per org, GST_PAYABLE and the
 * platform fee. The reversal credits PLATFORM_PROMO back and debits those
 * payables, with PLATFORM_FEE absorbing the residual so the txn balances to
 * the paise.
 *
 * The payables' source rows net first (earnings → REFUNDED, org clawback when
 * already paid out) so payout math and ledger stay coherent — EARNINGS_LEDGER_
 * DRIFT reconciles exactly this pairing. A free_ booking carries no overage
 * side-charges, so there is no Step-7.6 credit-back; its consumer invoice is
 * reversed by a credit note for the same share of the credit-funded value.
 *
 * No-op when no earnings rows exist: without them neither did the expert
 * pipeline nor the booking journal run, so there is nothing to invert —
 * posting anyway would credit PLATFORM_PROMO against a debit that never
 * happened.
 */
async function reverseFreeCreditSettlement(
  tx: Tx,
  input: {
    paymentId: string;
    refundId: string;
    initiatedByUserId: string | null;
    reason: string;
    /** A staged credit return: of `den` paise of credit, `before` was back before this stage and `after` is back with it. */
    share?: { before: number; after: number; den: number };
    /** This return exhausts the credit, so every leg takes its exact remainder. */
    completes?: boolean;
    /** The one session it pays for. */
    miss?: SessionMiss | null;
  },
): Promise<void> {
  const share = input.share;
  const final = input.completes ?? !share;
  /** `total` scaled to `restored` of the credit, floored; the whole of it without a share. */
  const upTo = (total: number, restored: "before" | "after") =>
    share
      ? Number((BigInt(total) * BigInt(share[restored])) / BigInt(share.den))
      : restored === "after"
        ? total
        : 0;
  // Each stage posts its cumulative target less what is already posted, so the
  // stages never pass the target and the final one lands the exact whole.
  const stage = (total: number, posted: number) =>
    Math.max(
      0,
      final ? total - posted : Math.min(total, upTo(total, "after")) - posted,
    );
  // The funding legs move with the credit itself: earlier stages posted the target at `before`.
  const fundingStage = (total: number) => stage(total, upTo(total, "before"));
  await stopPayoutsForRefundTx(tx, input.paymentId);
  const payment = await tx.payment.findUniqueOrThrow({
    where: { id: input.paymentId },
    select: {
      id: true,
      ...GST_CUTOFF_SELECT,
      originalAmountPaise: true,
      taxAmountPaise: true,
      legs: { select: { source: true, amountPaise: true } },
      earnings: {
        select: {
          id: true,
          expertProfileId: true,
          expertSharePaise: true,
          refundedSharePaise: true,
          status: true,
          cycleOrdinal: true,
          holdUntilAt: true,
          payoutId: true,
          releasedFromPayoutId: true,
          payout: {
            select: {
              ...EXPERT_SEND_SELECT,
              amountPaise: true,
              tdsAmountPaise: true,
              clawbackInitiatedAt: true,
            },
          },
        },
      },
      organizationEarnings: {
        select: {
          id: true,
          holdUntilAt: true,
          organizationId: true,
          orgSharePaise: true,
          refundedAmountPaise: true,
          status: true,
          orgPayoutId: true,
          releasedFromPayoutId: true,
          orgPayout: {
            select: {
              ...ORG_SEND_SELECT,
              clawbackInitiatedAt: true,
              netPayoutPaise: true,
            },
          },
        },
      },
    },
  });

  // The tax-inclusive value the credits funded, which is what the invoice billed.
  const promoLegs = payment.legs.reduce(
    (s, l) =>
      l.source === "REFERRAL_CREDIT" && l.amountPaise > 0
        ? s + l.amountPaise
        : s,
    0,
  );
  const promoTotal = fundingStage(promoLegs);
  const discountBack =
    promoLegs > 0
      ? 0
      : fundingStage(
          payment.originalAmountPaise + (payment.taxAmountPaise ?? 0),
        );

  await mintConsumerCreditNote(tx, {
    paymentId: input.paymentId,
    refundId: input.refundId,
    amountPaise: promoTotal + discountBack,
    reason: input.reason,
  });

  if (
    payment.earnings.length === 0 &&
    payment.organizationEarnings.length === 0
  )
    return;

  // Expert earnings net in full via the shared CAS writer.
  // `appliedByEarning` is what each row ACTUALLY absorbed (<= request); the TDS
  // filing and counter-posting below must read it, never the request.
  const appliedByEarning = new Map<string, number>();
  const taxBack = new Map<string, number>();
  const expertClawbacks = new Map<string, PendingExpertClawback>();
  // A plan's tranches bear the per-row targets' total, less what they already bear, in the refund order: undelivered first, paid last.
  const takes = await splitShares(tx, payment, {
    targetOf: (group) =>
      group.reduce(
        (total, e) =>
          total + stage(e.expertSharePaise, 0) - e.refundedSharePaise,
        0,
      ),
    name: input.refundId,
    miss: input.miss,
  });
  for (const earnings of payment.earnings) {
    // The rows' refunded totals are what is already posted; the final stage asks their exact unreversed rest.
    const delta = takes.expert.get(earnings.id) ?? 0;
    // #CASC — the shared writer repeats the cap and legal-source predicate in
    // the WHERE and asserts the transition itself, so a concurrent refund wins.
    const reversal = await applyCappedEarningReversal(tx, earnings, delta, {
      cause: "CREDIT_RETURN",
      refundId: input.refundId,
    });
    appliedByEarning.set(earnings.id, reversal.reversedPaise);
    if (reversal.lostRace) {
      console.warn(
        `Earnings ${earnings.id}: credit-funded cancel CAS lost, ` +
          `${reversal.reversedPaise} paise applied of ${delta} ` +
          `(${reversal.refundedSharePaise}/${earnings.expertSharePaise}).`,
      );
    }
    // The APPLIED paise; skipped at 0 so a refused CAS nets no withholding out.
    const tdsBack =
      earnings.payoutId && reversal.reversedPaise > 0
        ? await recordTdsReversal(tx, {
            payoutId: earnings.payoutId,
            expertProfileId: earnings.expertProfileId,
            earning: {
              id: earnings.id,
              reversedSharePaise: reversal.reversedPaise,
            },
            refundId: input.refundId,
          })
        : null;

    if (tdsBack) taxBack.set(earnings.id, tdsBack.reversedPaise);

    accumulatePaidExpertClawback(
      expertClawbacks,
      earnings,
      reversal.reversedPaise,
      tdsBack?.reversedPaise ?? 0,
    );
  }

  await applyPaidExpertClawbacks(tx, expertClawbacks, {
    refundId: input.refundId,
    reason: `credit-funded refund (${input.refundId})`,
  });

  // Org earnings (the expert's host org / collaborator orgs — not a
  // sponsor; referral credits never fund org-sponsored checkouts). Mirrors
  // cascade Step 7 including the COMPLETED-payout clawback record.
  //
  // `appliedByOrgEarning` is the org twin of `appliedByEarning` above.
  const appliedByOrgEarning = new Map<string, number>();
  for (const orgEarn of payment.organizationEarnings) {
    const orgDelta = takes.org.get(orgEarn.id) ?? 0;
    // #CASC — same shared CAS writer as the expert rows (org column names);
    // it asserts the transition itself before writing.
    const orgReversal = await applyCappedOrgEarningReversal(
      tx,
      orgEarn,
      orgDelta,
    );
    appliedByOrgEarning.set(orgEarn.id, orgReversal.reversedPaise);
    if (orgReversal.lostRace) {
      console.warn(
        `Org earnings ${orgEarn.id}: credit-funded cancel CAS lost, ` +
          `${orgReversal.reversedPaise} paise applied of ${orgDelta} ` +
          `(${orgReversal.refundedAmountPaise}/${orgEarn.orgSharePaise}).`,
      );
    }
    const orgApplied = orgReversal.reversedPaise;

    if (
      orgEarn.orgPayoutId &&
      orgEarn.orgPayout?.status === "COMPLETED" &&
      orgApplied > 0
    ) {
      // Gated on the APPLIED figure: a zero must post nothing, as `postLedgerTxn` throws on it.
      const debtPaise = await clawBackCompletedOrgPayout(tx, {
        orgPayout: { ...orgEarn.orgPayout, id: orgEarn.orgPayoutId },
        organizationId: orgEarn.organizationId,
        orgEarningsId: orgEarn.id,
        paymentId: input.paymentId,
        refundId: input.refundId,
        refundRowId: input.refundId,
        grossPaise: orgApplied,
        amountPaise: orgApplied,
        label: "Credit-funded cancellation clawback",
        initiatedByUserId: input.initiatedByUserId,
      });
      taxBack.set(orgEarn.id, orgApplied - debtPaise);
    }
  }

  const applied = { expert: appliedByEarning, org: appliedByOrgEarning };
  await recordSpared(
    tx,
    payment.id,
    input.refundId,
    takes.spared,
    applied,
    taxBack,
  );
  await bookTakenAfterFailure(
    tx,
    payment,
    input.refundId,
    takes.failed,
    applied,
  );

  // What earlier refund journals already posted to DISCOUNT and GST_PAYABLE.
  const basis = await refundReversalBasis(
    tx,
    input.paymentId,
    (paise) => upTo(paise, "after"),
    final,
  );
  // The counter-posting. Funding returns to PLATFORM_PROMO (the account the
  // REFERRAL_CREDIT legs were debited to); legacy pre-legs payments booked
  // their gross as DISCOUNT instead (#1003 shape).
  const credits: Posting[] = [];
  if (promoLegs > 0) {
    if (promoTotal > 0) {
      credits.push({
        account: { kind: "PLATFORM_PROMO" },
        direction: "CREDIT",
        amountPaise: promoTotal,
      });
    }
    // A coupon on a credit-funded booking was booked to DISCOUNT; it returns with the credits.
    const couponBack = stage(
      Math.max(basis.discountBookedPaise, 0),
      basis.discountBookedPaise - basis.discountRemainingPaise,
    );
    if (couponBack > 0) {
      credits.push({
        account: { kind: "DISCOUNT" },
        direction: "CREDIT",
        amountPaise: couponBack,
      });
    }
  } else if (discountBack > 0) {
    credits.push({
      account: { kind: "DISCOUNT" },
      direction: "CREDIT",
      amountPaise: discountBack,
    });
  }

  const fundingTotal = credits.reduce((s, c) => s + c.amountPaise, 0);
  // APPLIED, not requested: `platformPlug` absorbs the un-clawed remainder on
  // PLATFORM_FEE instead of over-debiting the payables.
  const consRev = payment.earnings.reduce(
    (s, e) => s + (appliedByEarning.get(e.id) ?? 0),
    0,
  );
  const orgRev = payment.organizationEarnings.reduce(
    (s, o) => s + (appliedByOrgEarning.get(o.id) ?? 0),
    0,
  );
  const taxPaise = payment.taxAmountPaise ?? 0;
  const gstRev =
    taxPaise > 0 && (await isPastConsumerGstCutoff(tx, payment))
      ? 0
      : stage(taxPaise, basis.gstReversedPaise);
  // PLATFORM_FEE is the residual plug (cascade Step 9 convention): positive →
  // the platform gives back its fee slice; negative (discount gap between the
  // funding and the shares) → the fee credit absorbs the shortfall.
  const platformPlug = fundingTotal - consRev - orgRev - gstRev;

  const debits: Posting[] = [];
  for (const earnings of payment.earnings) {
    // APPLIED paise, not the stage requested — debiting
    // the payable for paise the CAS never applied is the ledger-vs-earnings
    // divergence `reconcile-ledgers` raises as EARNINGS_LEDGER_DRIFT.
    const delta = appliedByEarning.get(earnings.id) ?? 0;
    if (delta > 0) {
      debits.push({
        account: {
          kind: "EXPERT_PAYABLE",
          expertProfileId: earnings.expertProfileId,
        },
        direction: "DEBIT",
        amountPaise: delta,
      });
    }
  }
  for (const orgEarn of payment.organizationEarnings) {
    // APPLIED paise, not the stage requested — debiting the
    // payable for paise the CAS never applied is the ledger-vs-earnings
    // divergence `reconcile-ledgers` raises as EARNINGS_LEDGER_DRIFT.
    const orgDelta = appliedByOrgEarning.get(orgEarn.id) ?? 0;
    if (orgDelta > 0) {
      debits.push({
        account: {
          kind: "ORG_PAYABLE",
          organizationId: orgEarn.organizationId,
        },
        direction: "DEBIT",
        amountPaise: orgDelta,
      });
    }
  }
  if (gstRev > 0) {
    debits.push({
      account: { kind: "GST_PAYABLE" },
      direction: "DEBIT",
      amountPaise: gstRev,
    });
  }
  if (platformPlug > 0) {
    debits.push({
      account: { kind: "PLATFORM_FEE" },
      direction: "DEBIT",
      amountPaise: platformPlug,
    });
  } else if (platformPlug < 0) {
    credits.push({
      account: { kind: "PLATFORM_FEE" },
      direction: "CREDIT",
      amountPaise: -platformPlug,
    });
  }

  const debitTotal = debits.reduce((s, d) => s + d.amountPaise, 0);
  const creditTotal = credits.reduce((s, c) => s + c.amountPaise, 0);
  // #1218-triage — a fully-zero settlement (zero-share earnings rows only)
  // produces empty postings on BOTH sides: that is a legitimate nothing-to-
  // journal outcome, not an imbalance. Only a one-sided non-empty total is
  // a real logic bug worth rolling back for.
  if (debits.length === 0 && credits.length === 0) {
    console.log(
      `ℹ️ free-credit reversal for payment ${input.paymentId}: zero-value settlement — no journal posted`,
    );
    return;
  }
  if (debitTotal === 0 || debitTotal !== creditTotal) {
    // Unreachable given the plug — a mismatch is a real logic bug. Throwing
    // rolls back the whole Serializable tx (Refund row included) for a clean
    // retry rather than half-applying the reversal.
    throw new Error(
      `free-credit reversal unbalanced for payment ${input.paymentId}: Dr ${debitTotal} Cr ${creditTotal}`,
    );
  }

  await postLedgerTxn(tx, {
    idempotencyKey: `refund:${input.refundId}`,
    kind: "REFUND",
    paymentId: input.paymentId,
    postings: [...debits, ...credits],
  });
}

/**
 * In-ledger reversal of an org-funded booking payment.
 *
 * Mirrors the shape `reverseClassMulti` uses per child — mint the Refund row,
 * run the proven cascade against it, flip it SUCCEEDED — inside one
 * Serializable transaction, which is what `applyRefundCascade` requires for
 * race-safety. There is no gateway leg to wait on, so unlike `refundPayment`
 * this settles in a single phase.
 */
async function refundInternalFundedPayment(
  input: {
    paymentId: string;
    amountPaise?: number;
    reason: string;
    initiatedByUserId?: string | null;
    dedupeKey?: string;
    supportRecommendationId?: string;
    keepSeat?: boolean;
    keepSeatIfPartial?: boolean;
    assertInTx?: RefundInput["assertInTx"];
  } & OwedMarkerInput,
): Promise<{ result: BookingRefundResult; seat: SeatDecision }> {
  const payment = await prisma.payment.findUnique({
    where: { id: input.paymentId, deletedAt: null },
    select: {
      id: true,
      userId: true,
      organizationId: true,
      amountPaise: true,
      paymentStatus: true,
      paymentGateway: true,
    },
  });
  if (!payment) {
    throw new RefundValidationError(
      `Payment ${input.paymentId} not found`,
      "PAYMENT_NOT_FOUND",
    );
  }
  if (payment.paymentStatus !== PaymentStatus.SUCCEEDED) {
    throw new RefundValidationError(
      `Payment ${input.paymentId} is not SUCCEEDED (status=${payment.paymentStatus}); cannot refund`,
      "PAYMENT_NOT_SUCCEEDED",
    );
  }

  // Staged inside the tx, attempted after it; a retried attempt re-stages.
  let notice: StagedRefundNotice | null = null;
  // An explicit amount is known up front, so its receipt renders before the transaction.
  const receipt =
    input.amountPaise === undefined
      ? null
      : await prepareRefundProcessedEmail(
          refundReceiptArgs(
            payment,
            input.amountPaise,
            "INTERNAL",
            input.reason,
          ),
        ).catch(() => null);
  const result = await withSerializableRetry(() =>
    prisma.$transaction(
      async (tx) => {
        await input.assertInTx?.(tx);
        // Re-derive the balance inside the Serializable tx so two concurrent
        // reversals cannot oversubscribe. A synthetic intent can never carry a
        // gateway dispute, so — unlike refundPayment — there is no chargeback
        // term to net out here.
        const priorRefunds = await tx.refund.findMany({
          where: {
            paymentId: payment.id,
            status: { in: [RefundStatus.SUCCEEDED, RefundStatus.PENDING] },
          },
          select: { amountPaise: true },
        });
        const refundable =
          payment.amountPaise -
          priorRefunds.reduce((a, r) => a + r.amountPaise, 0);
        if (refundable <= 0) {
          throw new RefundValidationError(
            `Payment ${payment.id} has no refundable balance`,
            "ALREADY_FULLY_REFUNDED",
          );
        }

        const requested = input.amountPaise ?? refundable;
        if (requested <= 0) {
          throw new RefundValidationError(
            `Refund amount must be positive; got ${requested}`,
            "INVALID_AMOUNT",
          );
        }
        if (requested > refundable) {
          throw new RefundValidationError(
            `Refund amount ${requested} exceeds refundable ${refundable} on payment ${payment.id}`,
            "AMOUNT_EXCEEDS_REFUNDABLE",
          );
        }
        // A class session goes back once per payment, as on the gateway rail; asked inside this Serializable reversal.
        if (
          input.dedupeKey &&
          (await sessionKeyAlreadyReturned(tx, {
            paymentId: payment.id,
            key: input.dedupeKey,
            amountPaise: requested,
            drivesMarker: input.owedMarker?.key === input.dedupeKey,
          }))
        ) {
          throw new RefundValidationError(
            SESSION_ALREADY_REFUNDED_MESSAGE,
            "SESSION_ALREADY_REFUNDED",
          );
        }
        const settledOwed = await claimOwedMarker(tx, payment.id, input, {
          kind: "amount",
          handPaise: requested,
          refundableBeforePaise: refundable,
        });
        const paysTopUps = await paysTopUpsTx(tx, payment.id, input, {
          handPaise: requested,
          settled: settledOwed,
        });
        const paysSession = await paysSessionTx(
          tx,
          payment.id,
          input.paysSession,
          { handPaise: requested, settled: settledOwed },
        );
        const refundRow = await tx.refund.create({
          data: {
            paymentId: payment.id,
            amountPaise: requested,
            reason: input.reason,
            status: RefundStatus.PENDING,
            // No gateway ever mints an id for these, so the row owns its own.
            // Random v4, not newId(): a unique placeholder for the gateway reference.
            refundId: `internal_${globalThis.crypto.randomUUID()}`,
            dedupeKey: input.dedupeKey ?? null,
            purpose: input.purpose ?? null,
            ...(input.supportRecommendationId
              ? {
                  supportRecommendation: {
                    connect: { id: input.supportRecommendationId },
                  },
                }
              : {}),
            paymentGateway: payment.paymentGateway,
            metadata: {
              initiatedByUserId: input.initiatedByUserId ?? null,
              source: "internal-funded",
              seatIntent: seatIntentOf(input),
              ...(settledOwed ? { settledOwed } : {}),
              ...(paysTopUps ? { paysTopUps } : {}),
              ...(paysSession ? { paysSession } : {}),
            } as Prisma.InputJsonValue,
          },
        });

        await applyReversal(tx, {
          source: { kind: "BOOKING", paymentId: payment.id },
          amountPaise: requested,
          reason: input.reason,
          refundId: refundRow.id,
          initiatedByUserId: input.initiatedByUserId ?? null,
        });

        await tx.refund.updateMany({
          where: { id: refundRow.id, status: RefundStatus.PENDING },
          data: { status: RefundStatus.SUCCEEDED },
        });

        // Same ordering rule as refundPayment Phase 3b: credit restoration
        // reads the cumulative SUCCEEDED refund total, so it must run after
        // the flip above or it under-restores.
        await reverseCreditsForPayment(
          payment.id,
          tx,
          requested,
          payment.amountPaise,
          refundRow.id,
        );

        // Settled above in this Serializable tx, so two partials that together return everything end the seat.
        const seat = await settleRefundSeatTx(tx, refundRow.id, {
          actorUserId: input.initiatedByUserId,
        });
        notice = await stageRefundNotice(
          tx,
          refundRow.id,
          payment,
          requested,
          "INTERNAL",
          noticeReason(settledOwed, input.reason),
          seat.bookingOver === true,
          receipt,
        );
        return {
          result: {
            refundId: refundRow.id,
            amountRefundedPaise: requested,
            rail: "INTERNAL" as const,
            ...(settledOwed ? { settledOwed } : {}),
          },
          seat,
        };
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        maxWait: 10_000,
        timeout: 15_000,
      },
    ),
  );
  await attemptRefundNotice(notice);
  return result;
}
