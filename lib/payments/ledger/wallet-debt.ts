/**
 * What an organisation's wallet owes us, read from the journals on its ORG_RECEIVABLE account and never stored: a
 * lost top-up its wallet could not cover, a refund of money it had already spent, and a member's unpaid extra charge.
 */
import { TOPUP_REFUND_SHORTFALL_KEY_PREFIX } from "@/lib/labels/money-labels";
import { sumPaise } from "@/lib/payments/utils/money";
import type { Tx } from "@/lib/prisma";

const LOSS_PREFIX = "chargeback:";
const TOPUP_PREFIX = "topup:";
/** `topup-refund-shortfall:dispute:<top-up key>:<gateway refund>`: the refunded top-up had paid a lost dispute. */
const REOPENED_PREFIX = `${TOPUP_REFUND_SHORTFALL_KEY_PREFIX}dispute:`;

/** `wallet-debt-repayment:<UTR>`: a bank transfer staff recorded. The reference alone, so one transfer pays once. */
const REPAYMENT_PREFIX = "wallet-debt-repayment:";
export const walletDebtRepaymentKey = (bankReference: string) =>
  `${REPAYMENT_PREFIX}${bankReference.trim().toUpperCase()}`;

/**
 * Key prefixes of the shortfalls a top-up settles, and of what settled them: top-ups, bank transfers, late overage recarves and
 * refunds of the booking an unpaid extra charge belongs to.
 * `clawback:` stays off: a payout clawback is recovered from the host's next payout, never a funder's top-up.
 */
const WALLET_DEBT_KEYS = [
  LOSS_PREFIX,
  TOPUP_REFUND_SHORTFALL_KEY_PREFIX,
  "overage-restore:",
  "overage-recarve:",
  "overage-refund:",
  TOPUP_PREFIX,
  REPAYMENT_PREFIX,
];

export const reopenedDisputeDebtKey = (
  topUpKey: string,
  gatewayRefundId: string,
) => `${REOPENED_PREFIX}${topUpKey}:${gatewayRefundId}`;

export interface WalletDebt {
  totalPaise: number;
  /** The part of `totalPaise` that lost disputes left; new bookings wait for it. */
  disputePaise: number;
  /** `disputePaise` by gateway dispute id. The oldest is paid first, so what is left is of the newest. */
  byDispute: Map<string, number>;
  /** What each top-up, by its client key, paid of the disputes' part and still pays. */
  repaidBy: Map<string, number>;
}

/** Replays the journals in order: a top-up or a transfer pays lost disputes first, a recarve or a booking's refund the member's charge. */
export async function readWalletDebt(
  db: Pick<Tx, "ledgerEntry">,
  organizationId: string,
): Promise<WalletDebt> {
  const entries = await db.ledgerEntry.findMany({
    relationLoadStrategy: "join",
    where: {
      account: { kind: "ORG_RECEIVABLE", organizationId },
      transaction: {
        OR: WALLET_DEBT_KEYS.map((prefix) => ({
          idempotencyKey: { startsWith: prefix },
        })),
      },
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: {
      direction: true,
      amountPaise: true,
      transaction: { select: { idempotencyKey: true } },
    },
  });
  let disputePaise = 0;
  let otherPaise = 0;
  const losses: { disputeId: string; paise: number }[] = [];
  const repaidBy = new Map<string, number>();
  const moveRepaid = (topUpKey: string, paise: number) =>
    repaidBy.set(topUpKey, (repaidBy.get(topUpKey) ?? 0) + paise);
  for (const { direction, amountPaise, transaction } of entries) {
    const key = transaction.idempotencyKey;
    const paise = sumPaise(amountPaise);
    if (key.startsWith(LOSS_PREFIX)) {
      disputePaise += paise;
      losses.push({ disputeId: key.slice(LOSS_PREFIX.length), paise });
    } else if (key.startsWith(REOPENED_PREFIX)) {
      disputePaise += paise;
      const ref = key.slice(REOPENED_PREFIX.length);
      moveRepaid(ref.slice(0, ref.lastIndexOf(":")), -paise);
    } else if (direction === "DEBIT") {
      otherPaise += paise;
    } else if (
      key.startsWith(TOPUP_PREFIX) ||
      key.startsWith(REPAYMENT_PREFIX)
    ) {
      const pays = Math.min(disputePaise, paise);
      disputePaise -= pays;
      otherPaise -= paise - pays;
      if (key.startsWith(TOPUP_PREFIX)) {
        moveRepaid(key.slice(TOPUP_PREFIX.length), pays);
      }
    } else {
      const own = Math.min(otherPaise, paise);
      otherPaise -= own;
      disputePaise -= paise - own;
    }
  }
  const byDispute = new Map<string, number>();
  let left = disputePaise;
  for (const { disputeId, paise } of losses.reverse()) {
    const owed = Math.min(left, paise);
    if (owed > 0) byDispute.set(disputeId, owed);
    left -= owed;
  }
  return {
    totalPaise: Math.max(0, disputePaise + otherPaise),
    disputePaise,
    byDispute,
    repaidBy,
  };
}

/** What a bank transfer may pay: the lost disputes' part of the debt, never more than the whole of it. */
export async function disputeDebtPaise(
  db: Pick<Tx, "ledgerEntry">,
  organizationId: string,
): Promise<number> {
  const { disputePaise, totalPaise } = await readWalletDebt(db, organizationId);
  return Math.max(0, Math.min(disputePaise, totalPaise));
}
