import type { Tx } from "@/lib/prisma";
import { recordSystemErrorSafe } from "@/lib/enterprise/system-events";
import { reportSentryError } from "@/lib/observability/report";
import { postLedgerTxn } from "@/lib/payments/ledger/post";
import { prorate } from "@/lib/payments/utils/money";
import { stageRaisedClawback } from "./clawback-notifications";

function consultantClawbackKey(
  refundId: string,
  consultantPayoutId: string,
): string {
  return `clawback:${refundId}:${consultantPayoutId}`;
}

export type PendingConsultantClawback = {
  expertProfileId: string;
  netAmountPaise: number;
  clawbackInitiatedAt: Date | null;
};

/** Clawback journal, idempotent on `clawback:<refundId>:<payoutId>`. */
export async function postConsultantPayoutClawback(
  tx: Tx,
  input: {
    refundId: string;
    consultantPayoutId: string;
    expertProfileId: string;
    amountPaise: number;
    reason: string;
  },
): Promise<void> {
  const {
    consultantPayoutId,
    expertProfileId: consultantProfileId,
    amountPaise,
  } = input;
  let posted: Awaited<ReturnType<typeof postLedgerTxn>>;
  try {
    posted = await postLedgerTxn(tx, {
      idempotencyKey: consultantClawbackKey(input.refundId, consultantPayoutId),
      kind: "PAYOUT",
      payoutId: consultantPayoutId,
      description: `Consultant payout clawback: ${amountPaise} paise from payout ${consultantPayoutId} (${input.reason})`,
      postings: [
        {
          account: {
            kind: "CONSULTANT_RECEIVABLE",
            expertProfileId: consultantProfileId,
          },
          direction: "DEBIT",
          amountPaise,
        },
        {
          account: {
            kind: "CONSULTANT_PAYABLE",
            expertProfileId: consultantProfileId,
          },
          direction: "CREDIT",
          amountPaise,
        },
      ],
    });
  } catch (err) {
    reportSentryError(err, { subsystem: "payments", level: "fatal" });
    console.error(
      `[ledger] consultant payout clawback posting FAILED for payout ${consultantPayoutId} (refund tx rolls back): ${err instanceof Error ? err.message : String(err)}`,
    );
    void recordSystemErrorSafe({
      organizationId: null,
      category: "LEDGER",
      summary: `Consultant payout clawback ledger posting failed for payout ${consultantPayoutId}`,
      err,
      context: {
        consultantPayoutId,
        consultantProfileId,
        refundId: input.refundId,
      },
    });
    throw err;
  }
  await stageRaisedClawback(tx, posted, {
    payee: { rail: "CONSULTANT", expertProfileId: consultantProfileId },
    payoutId: consultantPayoutId,
    amountPaise,
  });
}

/**
 * Accumulate the net post-TDS clawback owed by a consultant on an already-PAID
 * earning row whose payout is COMPLETED.
 *
 * Uses the payout's net fraction `(payoutGross - payoutTds) / payoutGross`
 * because the bank wire only transferred the net amount to the consultant.
 */
export function accumulatePaidConsultantClawback(
  map: Map<string, PendingConsultantClawback>,
  earnings: {
    status: string;
    expertProfileId: string;
    payoutId: string | null;
    payout?: {
      status?: string | null;
      amountPaise?: number | bigint | null;
      tdsAmountPaise?: number | bigint | null;
      clawbackInitiatedAt?: Date | null;
    } | null;
  },
  reversedPaise: number,
): void {
  if (
    earnings.status !== "PAID" ||
    !earnings.payoutId ||
    earnings.payout?.status !== "COMPLETED" ||
    reversedPaise <= 0
  ) {
    return;
  }
  const payoutGross = Number(earnings.payout.amountPaise ?? 0);
  const payoutTds = Number(earnings.payout.tdsAmountPaise ?? 0);
  const netClawbackPaise =
    payoutGross > 0
      ? prorate(
          reversedPaise,
          Math.max(0, payoutGross - payoutTds),
          payoutGross,
        )
      : reversedPaise;
  if (netClawbackPaise <= 0) return;
  const prev = map.get(earnings.payoutId);
  map.set(earnings.payoutId, {
    expertProfileId: earnings.expertProfileId,
    netAmountPaise: (prev?.netAmountPaise ?? 0) + netClawbackPaise,
    clawbackInitiatedAt:
      prev?.clawbackInitiatedAt ?? earnings.payout.clawbackInitiatedAt ?? null,
  });
}

export async function applyPaidConsultantClawbacks(
  tx: Tx,
  map: Map<string, PendingConsultantClawback>,
  input: {
    refundId: string;
    reason: string;
    onApplied?: (
      consultantPayoutId: string,
      claw: PendingConsultantClawback,
    ) => Promise<void>;
  },
): Promise<boolean> {
  let initiated = false;
  for (const [consultantPayoutId, claw] of map) {
    if (claw.netAmountPaise <= 0) continue;
    await tx.expertPayout.update({
      where: { id: consultantPayoutId },
      data: {
        clawbackAmountPaise: { increment: claw.netAmountPaise },
        clawbackInitiatedAt: claw.clawbackInitiatedAt ? undefined : new Date(),
      },
    });
    await postConsultantPayoutClawback(tx, {
      refundId: input.refundId,
      consultantPayoutId,
      expertProfileId: claw.expertProfileId,
      amountPaise: claw.netAmountPaise,
      reason: input.reason,
    });
    if (input.onApplied) {
      await input.onApplied(consultantPayoutId, claw);
    }
    initiated = true;
  }
  return initiated;
}
