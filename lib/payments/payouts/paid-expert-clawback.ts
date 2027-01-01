import type { Tx } from "@/lib/prisma";
import { recordSystemErrorSafe } from "@/lib/enterprise/system-events";
import { reportSentryError } from "@/lib/observability/report";
import { postLedgerTxn } from "@/lib/payments/ledger/post";
import { stageRaisedClawback } from "./clawback-notifications";

function expertClawbackKey(refundId: string, expertPayoutId: string): string {
  return `clawback:${refundId}:${expertPayoutId}`;
}

export type PendingExpertClawback = {
  expertProfileId: string;
  netAmountPaise: number;
  clawbackInitiatedAt: Date | null;
};

/** Clawback journal, idempotent on `clawback:<refundId>:<payoutId>`. */
export async function postExpertPayoutClawback(
  tx: Tx,
  input: {
    refundId: string;
    expertPayoutId: string;
    expertProfileId: string;
    amountPaise: number;
    reason: string;
    /** The approved sentence its notice carries instead of the generic body. */
    message?: string;
  },
): Promise<void> {
  const { expertPayoutId, expertProfileId, amountPaise } = input;
  let posted: Awaited<ReturnType<typeof postLedgerTxn>>;
  try {
    posted = await postLedgerTxn(tx, {
      idempotencyKey: expertClawbackKey(input.refundId, expertPayoutId),
      kind: "PAYOUT",
      payoutId: expertPayoutId,
      description: `Expert payout clawback: ${amountPaise} paise from payout ${expertPayoutId} (${input.reason})`,
      postings: [
        {
          account: {
            kind: "EXPERT_RECEIVABLE",
            expertProfileId,
          },
          direction: "DEBIT",
          amountPaise,
        },
        {
          account: {
            kind: "EXPERT_PAYABLE",
            expertProfileId,
          },
          direction: "CREDIT",
          amountPaise,
        },
      ],
    });
  } catch (err) {
    reportSentryError(err, { subsystem: "payments", level: "fatal" });
    console.error(
      `[ledger] expert payout clawback posting FAILED for payout ${expertPayoutId} (refund tx rolls back): ${err instanceof Error ? err.message : String(err)}`,
    );
    void recordSystemErrorSafe({
      organizationId: null,
      category: "LEDGER",
      summary: `Expert payout clawback ledger posting failed for payout ${expertPayoutId}`,
      err,
      context: {
        expertPayoutId,
        expertProfileId,
        refundId: input.refundId,
      },
    });
    throw err;
  }
  await stageRaisedClawback(tx, posted, {
    payee: { rail: "EXPERT", expertProfileId },
    payoutId: expertPayoutId,
    amountPaise,
    message: input.message,
  });
}

/**
 * Accumulate the clawback owed by an expert on an already-PAID earning row
 * whose payout is COMPLETED: the share reversed less the tax given back on it,
 * so the two together return exactly the share whatever else the payout held.
 */
export function accumulatePaidExpertClawback(
  map: Map<string, PendingExpertClawback>,
  earnings: {
    status: string;
    expertProfileId: string;
    payoutId: string | null;
    payout?: {
      status?: string | null;
      clawbackInitiatedAt?: Date | null;
    } | null;
  },
  reversedPaise: number,
  tdsReversedPaise: number,
): void {
  if (
    earnings.status !== "PAID" ||
    !earnings.payoutId ||
    earnings.payout?.status !== "COMPLETED" ||
    reversedPaise <= 0
  ) {
    return;
  }
  const netClawbackPaise = Math.max(0, reversedPaise - tdsReversedPaise);
  if (netClawbackPaise <= 0) return;
  const prev = map.get(earnings.payoutId);
  map.set(earnings.payoutId, {
    expertProfileId: earnings.expertProfileId,
    netAmountPaise: (prev?.netAmountPaise ?? 0) + netClawbackPaise,
    clawbackInitiatedAt:
      prev?.clawbackInitiatedAt ?? earnings.payout.clawbackInitiatedAt ?? null,
  });
}

export async function applyPaidExpertClawbacks(
  tx: Tx,
  map: Map<string, PendingExpertClawback>,
  input: {
    refundId: string;
    reason: string;
    message?: (debtPaise: number, rail: "EXPERT") => string;
    onApplied?: (
      expertPayoutId: string,
      claw: PendingExpertClawback,
    ) => Promise<void>;
  },
): Promise<boolean> {
  let initiated = false;
  for (const [expertPayoutId, claw] of map) {
    if (claw.netAmountPaise <= 0) continue;
    await tx.expertPayout.update({
      where: { id: expertPayoutId },
      data: {
        clawbackAmountPaise: { increment: claw.netAmountPaise },
        clawbackInitiatedAt: claw.clawbackInitiatedAt ? undefined : new Date(),
      },
    });
    await postExpertPayoutClawback(tx, {
      refundId: input.refundId,
      expertPayoutId,
      expertProfileId: claw.expertProfileId,
      amountPaise: claw.netAmountPaise,
      reason: input.reason,
      message: input.message?.(claw.netAmountPaise, "EXPERT"),
    });
    if (input.onApplied) {
      await input.onApplied(expertPayoutId, claw);
    }
    initiated = true;
  }
  return initiated;
}
