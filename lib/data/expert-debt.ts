/**
 * What an expert owes the platform and how it came about, read from the journals on their
 * EXPERT_RECEIVABLE account in one joined statement. The debt is the account's balance, never stored.
 */
import type { PrismaLike } from "@/lib/prisma";
import { ledgerAccountId } from "@/lib/payments/ledger/post";
import { sumPaise } from "@/lib/payments/utils/money";
import {
  classifyReceivableJournal,
  CLAWBACK_VOID_KEY_PREFIX,
  clawbackDriverOf,
  DISPUTE_FEE_KEY_FAMILY,
  type ReceivableJournalKind,
} from "@/lib/payments/payouts/clawback-recovery";
import { expertOwesLine } from "@/lib/dashboard/payout-failure-words";

export interface ExpertDebtLine {
  at: Date;
  kind: ReceivableJournalKind;
  paise: number;
  payoutId: string | null;
  /** What raised an OWED line; null on every other line. */
  driver: "REFUND" | "DISPUTE" | "DISPUTE_FEE" | "SHORTFALL" | null;
}

export interface ExpertDebt {
  owedPaise: number;
  /** Oldest first. */
  lines: ExpertDebtLine[];
  /** The sentence the expert reads while they owe money; null when they owe nothing. */
  howRecovered: string | null;
}

export async function readExpertDebt(
  db: PrismaLike,
  expertProfileId: string,
): Promise<ExpertDebt> {
  const entries = await db.ledgerEntry.findMany({
    where: {
      accountId: ledgerAccountId({
        kind: "EXPERT_RECEIVABLE",
        expertProfileId,
      }),
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: {
      direction: true,
      amountPaise: true,
      createdAt: true,
      transaction: { select: { idempotencyKey: true, payoutId: true } },
    },
    relationLoadStrategy: "join",
  });
  let balance = 0;
  const lines = entries.map((e): ExpertDebtLine => {
    const paise = sumPaise(e.amountPaise);
    balance += e.direction === "DEBIT" ? paise : -paise;
    const kind = classifyReceivableJournal(
      e.transaction.idempotencyKey,
      e.direction,
      "EXPERT",
    );
    return {
      at: e.createdAt,
      kind,
      paise,
      payoutId: e.transaction.payoutId,
      driver:
        kind === "OWED" ? clawbackDriverOf(e.transaction.idempotencyKey) : null,
    };
  });
  const owedPaise = Math.max(0, balance);
  return {
    owedPaise,
    lines,
    howRecovered:
      owedPaise > 0
        ? expertOwesLine(
            owedPaise,
            lines.filter((l) => l.driver === "DISPUTE_FEE").length >
              entries.filter((e) =>
                e.transaction.idempotencyKey.startsWith(
                  `${CLAWBACK_VOID_KEY_PREFIX}${DISPUTE_FEE_KEY_FAMILY}`,
                ),
              ).length,
          )
        : null,
  };
}
