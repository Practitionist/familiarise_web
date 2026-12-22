/**
 * Takes back what the reversal of a sale costs the expert and the host organisation: their earnings, the tax withheld
 * on them, and a debt where a payout already left.
 */
import type { Prisma } from "@prisma/client";

import type { Tx } from "@/lib/prisma";
import { recordSystemEventSafe } from "@/lib/enterprise/system-events";
import {
  applyCappedEarningReversal,
  applyCappedOrgEarningReversal,
  type EarningReversalSource,
} from "@/lib/payments/payouts/earning-reversal-cas";
import { allocateCycleClawback } from "@/lib/payments/payouts/earnings-reversal";
import {
  accumulatePaidConsultantClawback,
  applyPaidConsultantClawbacks,
  type PendingConsultantClawback,
} from "@/lib/payments/payouts/paid-consultant-clawback";
import { recordTdsReversal } from "@/lib/payments/tax/tds-service";
import { prorate } from "@/lib/payments/utils/money";
import { clawBackCompletedOrgPayout } from "./reversal-engine";

/** A payment's earnings, with the payouts a reversal may have to claw back from. */
export const PAYMENT_SHARES_INCLUDE = {
  earnings: {
    include: {
      payout: {
        select: {
          status: true,
          amountPaise: true,
          tdsAmountPaise: true,
          clawbackInitiatedAt: true,
        },
      },
    },
  },
  organizationEarnings: { include: { orgPayout: true } },
} satisfies Prisma.PaymentInclude;

export const readPaymentShares = (tx: Tx, paymentId: string) =>
  tx.payment.findUniqueOrThrow({
    where: { id: paymentId },
    include: PAYMENT_SHARES_INCLUDE,
  });
type SharedPayment = Pick<
  Awaited<ReturnType<typeof readPaymentShares>>,
  "id" | "amountPaise" | "earnings" | "organizationEarnings"
>;

/** What takes the shares back, as the reversal rows, the tax and the clawback journals name it. */
type ShareReversalBy = {
  source: EarningReversalSource;
  /** The Refund row behind it, if any. */
  refundId?: string;
  /** Names the clawback journals. */
  key: string;
  amountPaise: number;
  reason: string;
  initiatedByUserId?: string | null;
};

/**
 * Brings every share of the payment to its floored part of a sale reversed up to `reversedPaise` in all, less what it
 * already gave back, so split reversals round as one.
 */
export async function reverseShares(
  tx: Tx,
  payment: SharedPayment,
  reversedPaise: number,
  by: ShareReversalBy,
) {
  const shareReversal = (total: number, reversed: number): number =>
    Math.max(0, prorate(total, reversedPaise, payment.amountPaise) - reversed);

  // -----------------------------------------------------------------------
  // Step 6: ConsultantEarnings reversal.
  // -----------------------------------------------------------------------
  // A subscription's rows are one tranche per cycle, and the refund
  // is the UNDELIVERED sessions, so the clawback (one proportion of the
  // summed share) is consumed newest-tranche-first rather than pro rata per
  // row. Rows with no ordinal keep the per-row proportion below; the ledger
  // debits in Step 9 read what each row actually absorbed.
  const trancheRows = payment.earnings.filter(
    (e) => typeof e.cycleOrdinal === "number",
  );
  const trancheAbsorb = new Map(
    allocateCycleClawback(
      trancheRows,
      shareReversal(
        trancheRows.reduce((s, e) => s + e.expertSharePaise, 0),
        trancheRows.reduce((s, e) => s + e.refundedSharePaise, 0),
      ),
    ).map((a) => [a.id, a.absorbPaise] as const),
  );
  const reversalOf = (earnings: (typeof payment.earnings)[number]): number =>
    typeof earnings.cycleOrdinal !== "number"
      ? shareReversal(earnings.expertSharePaise, earnings.refundedSharePaise)
      : (trancheAbsorb.get(earnings.id) ?? 0);

  let consultantEarningsReversed = 0;
  // What each row ACTUALLY absorbed, by earning id (absent = 0). Step 9's
  // debits and the TDS filing read this, never `reversalOf(row)`: booking the
  // request is the EARNINGS_LEDGER_DRIFT that reconcile-ledgers raises.
  const appliedByEarning = new Map<string, number>();
  let clawbackInitiated = false;
  const consultantClawbacks = new Map<string, PendingConsultantClawback>();
  for (const earnings of payment.earnings) {
    const shareReversal = reversalOf(earnings);
    if (shareReversal <= 0) continue;
    // Capped at the share, so a second reversal never takes it past the whole; the cap and the
    // status predicate live in the writer's WHERE, which also asserts the transition.
    const reversal = await applyCappedEarningReversal(
      tx,
      earnings,
      shareReversal,
      by.source,
    );
    appliedByEarning.set(earnings.id, reversal.reversedPaise);
    if (reversal.lostRace) {
      // Someone else owns this row's reversal now (or we only got the residual
      // after a re-read). Report it — and do NOT count the row as reversed by
      // this cascade unless this call actually moved paise.
      console.warn(
        `Earnings ${earnings.id}: refund cascade CAS lost, ` +
          `${reversal.reversedPaise} paise applied of ${shareReversal} ` +
          `(${reversal.refundedSharePaise}/${earnings.expertSharePaise}).`,
      );
    }
    if (reversal.reversedPaise > 0) consultantEarningsReversed++;

    // A share already paid out gives back the tax its payout withheld on it, so the quarterly return nets out.
    const tdsBack =
      earnings.payoutId && reversal.reversedPaise > 0
        ? await recordTdsReversal(tx, {
            payoutId: earnings.payoutId,
            expertProfileId: earnings.expertProfileId,
            earning: {
              id: earnings.id,
              reversedSharePaise: reversal.reversedPaise,
            },
            refundId: by.refundId,
          })
        : null;

    // Decided from the earning and its payout alone: whoever funded the
    // payment, a share already paid out is owed back by the consultant.
    accumulatePaidConsultantClawback(
      consultantClawbacks,
      earnings,
      reversal.reversedPaise,
      tdsBack?.reversedPaise ?? 0,
    );
  }

  if (
    await applyPaidConsultantClawbacks(tx, consultantClawbacks, {
      refundId: by.key,
      reason: by.reason,
      onApplied: async (consultantPayoutId, claw) => {
        await recordSystemEventSafe({
          db: tx,
          organizationId: null,
          category: "PAYOUT",
          severity: "WARN",
          message: `Consultant payout clawback initiated: ${claw.netAmountPaise} paise from payout ${consultantPayoutId}`,
          context: {
            paymentId: payment.id,
            refundId: by.key,
            consultantPayoutId,
            consultantProfileId: claw.expertProfileId,
            clawbackPaise: claw.netAmountPaise,
          },
        });
      },
    })
  ) {
    clawbackInitiated = true;
  }

  // -----------------------------------------------------------------------
  // Step 7: OrganizationEarnings reversal + clawback.
  // -----------------------------------------------------------------------
  let organizationEarningsReversed = 0;
  // Only an organisation payout clawback writes the organisation's own audit
  // row; a consultant clawback does not stand in for it.
  let orgClawbackAudited = false;
  // What each ORG row ACTUALLY absorbed, keyed by earning id — the org twin of
  // `appliedByEarning` above, for the identical reason.
  const appliedByOrgEarning = new Map<string, number>();

  for (const orgEarn of payment.organizationEarnings) {
    // `refundedAmountPaise` is the organisation's part only; the expert's is on their own earning.
    const orgShareRev = shareReversal(
      orgEarn.orgSharePaise,
      orgEarn.refundedAmountPaise,
    );
    if (orgShareRev <= 0) continue;

    // Capped at the organisation's share by the shared writer, as above.
    const orgReversal = await applyCappedOrgEarningReversal(
      tx,
      orgEarn,
      orgShareRev,
    );
    if (orgReversal.lostRace) {
      // Someone else owns this row's reversal now (or we only got the residual
      // after a re-read). Report it — and do NOT count the row as reversed by
      // this cascade unless this call actually moved paise.
      console.warn(
        `Org earnings ${orgEarn.id}: refund cascade CAS lost, ` +
          `${orgReversal.reversedPaise} paise applied of ${orgShareRev} ` +
          `(${orgReversal.refundedAmountPaise}/${orgEarn.orgSharePaise}).`,
      );
    }
    // What this row ACTUALLY absorbed; everything below reads it, never
    // `orgShareRev`. 0 means post nothing (`postLedgerTxn` throws on 0).
    const orgApplied = orgReversal.reversedPaise;
    appliedByOrgEarning.set(orgEarn.id, orgApplied);
    if (orgApplied > 0) organizationEarningsReversed++;

    // Clawback: if this earnings row was already rolled into a payout
    // and that payout is COMPLETED (bank wire left), record the
    // clawback on the payout itself; the next payout nets it.
    if (
      orgEarn.orgPayoutId &&
      orgEarn.orgPayout?.status === "COMPLETED" &&
      orgApplied > 0
    ) {
      await clawBackCompletedOrgPayout(tx, {
        orgPayout: { ...orgEarn.orgPayout, id: orgEarn.orgPayoutId },
        organizationId: orgEarn.organizationId,
        orgEarningsId: orgEarn.id,
        paymentId: payment.id,
        refundId: by.key,
        grossPaise: orgApplied,
        amountPaise: by.amountPaise,
        label: "Refund clawback initiated",
        initiatedByUserId: by.initiatedByUserId ?? null,
      });

      clawbackInitiated = true;
      orgClawbackAudited = true;
    }
  }

  return {
    /** What each expert's and organisation's earning gave back, by id; absent means 0. */
    appliedByEarning,
    appliedByOrgEarning,
    consultantEarningsReversed,
    organizationEarningsReversed,
    clawbackInitiated,
    /** An organisation payout clawback wrote the organisation's audit row. */
    orgClawbackAudited,
  };
}
