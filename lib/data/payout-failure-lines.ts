/**
 * The approved line each failed or returned expert payout shows on the Earnings page and the payout page,
 * read from the payout rows and, only when a row has a bank-reported class, one grouped read of the
 * earnings it released that still wait in the balance.
 */
import type { PrismaLike } from "@/lib/prisma";
import {
  failedForPracticeMoney,
  payoutFailureLine,
  PRACTICE_PAYOUT_WORDS,
  wentToEarlierAccount,
} from "@/lib/dashboard/payout-failure-words";
import { payoutAccountHold } from "@/lib/payments/payouts/payout-requirements";

/** A payout row read with `PAYOUT_FAILURE_FACTS_SELECT` (payout-service.ts) beside its id, status, amount and processedAt. */
export interface PayoutFailureFactsRow {
  id: string;
  status: string;
  amountPaise: number;
  processedAt: Date | null;
  failureReason: string | null;
  failureClass: "BAD_ACCOUNT" | "TRANSIENT" | "OTHER" | null;
  failureCode: string | null;
  attempt: number;
  retriedBy: { id: string } | null;
  sentFundAccountId: string | null;
  payoutAccount: {
    isVerified: boolean;
    isDefault: boolean;
    payoutsFrozenAt: Date | null;
    payoutsAllowedFromAt: Date | null;
  } | null;
}

/** Each classified failed or returned payout's line, and one that held practice money, by payout id; `payoutsPaused` is the stop switch or the expert's pause. */
export async function payoutFailureLines(
  db: PrismaLike,
  expertProfileId: string,
  rows: readonly PayoutFailureFactsRow[],
  payoutsPaused: boolean,
): Promise<Map<string, string>> {
  const lines = new Map<string, string>();
  for (const r of rows) {
    if (r.status === "FAILED" && failedForPracticeMoney(r.failureReason)) {
      lines.set(r.id, PRACTICE_PAYOUT_WORDS);
    }
  }
  const classified = rows.filter(
    (r) =>
      (r.status === "FAILED" || r.status === "REVERSED") &&
      !lines.has(r.id) &&
      (r.failureClass === "BAD_ACCOUNT" ||
        r.failureClass === "TRANSIENT" ||
        wentToEarlierAccount(r.sentFundAccountId, r.payoutAccount)),
  );
  if (classified.length === 0) return lines;
  const waiting = await db.expertEarnings.groupBy({
    by: ["releasedFromPayoutId"],
    where: {
      expertProfileId,
      status: "READY",
      payoutId: null,
      releasedFromPayoutId: { in: classified.map((r) => r.id) },
    },
  });
  const waitingIds = new Set(waiting.map((w) => w.releasedFromPayoutId));
  for (const r of classified) {
    const account = r.payoutAccount;
    const line = payoutFailureLine({
      status: r.status,
      amountPaise: r.amountPaise,
      failureClass: r.failureClass,
      failureCode: r.failureCode,
      attempt: r.attempt,
      completedBeforeReturn: r.processedAt !== null,
      retried: r.retriedBy !== null,
      moneyWaiting: waitingIds.has(r.id),
      earlierAccount: wentToEarlierAccount(r.sentFundAccountId, account),
      retryPossible:
        !payoutsPaused &&
        account !== null &&
        account.isDefault &&
        account.isVerified &&
        payoutAccountHold(account) === null,
    });
    if (line) lines.set(r.id, line);
  }
  return lines;
}
