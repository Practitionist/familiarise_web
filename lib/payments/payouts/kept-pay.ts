/**
 * Pay the bank already had for a session the platform's own problem voided: the refund leaves it with its payee and
 * the platform bears it. One journal per refund and share says so (`kept-pay:<refund>:<share>`), and every later
 * reversal and every date reads it, so the share is neither clawed back nor counted for another session.
 */
import { postLedgerTxn } from "@/lib/payments/ledger/post";
import { sumPaise } from "@/lib/payments/utils/money";
import type { Tx } from "@/lib/prisma";
import { isUnsentPayout } from "./cancel-open-payouts";
import { allocateCycleClawback, type ClawbackRow } from "./earnings-reversal";

export const KEPT_PAY_KEY_PREFIX = "kept-pay:";
const RETURNED_KEY_PREFIX = "kept-pay-returned:";

export interface KeptPay {
  paymentId: string;
  refundId: string;
  /** The expert's or the organisation's earning. */
  shareId: string;
  paise: number;
}

/** What the platform bears of these payments' shares now; a share the bank handed back is no longer kept. */
export async function readKeptPay(
  tx: Pick<Tx, "ledgerTransaction">,
  paymentIds: readonly string[],
): Promise<KeptPay[]> {
  if (paymentIds.length === 0) return [];
  const rows = await tx.ledgerTransaction.findMany({
    where: {
      paymentId: { in: [...paymentIds] },
      OR: [
        { idempotencyKey: { startsWith: KEPT_PAY_KEY_PREFIX } },
        { idempotencyKey: { startsWith: RETURNED_KEY_PREFIX } },
      ],
    },
    select: {
      idempotencyKey: true,
      paymentId: true,
      entries: { select: { direction: true, amountPaise: true } },
    },
  });
  const keys = new Set(rows.map((r) => r.idempotencyKey));
  return rows.flatMap((r) => {
    if (!r.idempotencyKey.startsWith(KEPT_PAY_KEY_PREFIX)) return [];
    const named = r.idempotencyKey.slice(KEPT_PAY_KEY_PREFIX.length);
    if (!r.paymentId || keys.has(`${RETURNED_KEY_PREFIX}${named}`)) return [];
    const [refundId, shareId] = named.split(":");
    const paise = r.entries
      .filter((e) => e.direction === "DEBIT")
      .reduce((sum, e) => sum + sumPaise(e.amountPaise), 0);
    return [{ paymentId: r.paymentId, refundId, shareId, paise }];
  });
}

/** What the platform bears of these shares together. */
export const keptPaiseOf = (
  kept: readonly KeptPay[],
  shares: readonly { id: string }[],
): number =>
  kept
    .filter((k) => shares.some((s) => s.id === k.shareId))
    .reduce((sum, k) => sum + k.paise, 0);

/** The platform's cost of a share it leaves with its payee; the refund's own journal had put it on the platform's fee. */
export async function postKeptPay(tx: Tx, kept: KeptPay): Promise<void> {
  await postLedgerTxn(tx, {
    idempotencyKey: `${KEPT_PAY_KEY_PREFIX}${kept.refundId}:${kept.shareId}`,
    kind: "REFUND",
    paymentId: kept.paymentId,
    description: `Pay already sent for a session lost to a platform problem stays with its payee: ${kept.paise} paise`,
    postings: [
      {
        account: { kind: "PLATFORM_GOODWILL" },
        direction: "DEBIT",
        amountPaise: kept.paise,
      },
      {
        account: { kind: "PLATFORM_FEE" },
        direction: "CREDIT",
        amountPaise: kept.paise,
      },
    ],
  });
}

/** The bank handed a kept share back unpaid: `applied` of it leaves the payee's payable, and the platform's cost ends. */
export async function postKeptPayReturned(
  tx: Tx,
  kept: KeptPay,
  payee:
    | { kind: "EXPERT_PAYABLE"; expertProfileId: string }
    | { kind: "ORG_PAYABLE"; organizationId: string },
  applied: number,
): Promise<void> {
  if (applied <= 0) return;
  await postLedgerTxn(tx, {
    idempotencyKey: `${RETURNED_KEY_PREFIX}${kept.refundId}:${kept.shareId}`,
    kind: "REFUND",
    paymentId: kept.paymentId,
    postings: [
      { account: payee, direction: "DEBIT", amountPaise: applied },
      {
        account: { kind: "PLATFORM_GOODWILL" },
        direction: "CREDIT",
        amountPaise: applied,
      },
    ],
  });
}

/** The voided session a refund pays for, when its cause was not the expert's. */
export interface PlatformMiss {
  voidedAt: Date;
  /** Sessions the shares were divided over. */
  sessionsSold: number;
  /** Sessions still standing as held that ended before it: their pay came first. */
  heldBefore: number;
}

/** One earning as the split reads it; `payee` groups the rows of one person. */
export interface ReversibleShare extends ClawbackRow {
  payee: string;
  /** When its payout's request to the bank started; null while nothing was sent. */
  sentAt: Date | null;
}

type PayoutFacts = Parameters<typeof isUnsentPayout>[0] & {
  processedAt?: Date | null;
  createdAt?: Date | null;
};

/** When a share's pay left for the bank; null while it has not. */
export function sentAtOf(
  status: string,
  payout: PayoutFacts | null | undefined,
): Date | null {
  if (status !== "PAID" && status !== "BATCHED") return null;
  if (status === "BATCHED" && (!payout || isUnsentPayout(payout))) return null;
  return (
    payout?.sendStartedAt ??
    payout?.processedAt ??
    payout?.createdAt ??
    new Date(0)
  );
}

/**
 * Splits what a refund asks of the shares into what they give back and what the platform bears. With no
 * {@link PlatformMiss} the shares bear all of it, unsent first and paid last. With one, pay the bank already had
 * for that session is kept whole, and otherwise only unsent shares give anything back. Pure.
 */
export function splitReversal(
  rows: readonly ReversibleShare[],
  targetOf: (rows: readonly ReversibleShare[]) => number,
  miss: PlatformMiss | null,
  kept: readonly KeptPay[],
): { take: Map<string, number>; keep: Map<string, number> } {
  const take = new Map<string, number>();
  const keep = new Map<string, number>();
  const groups = new Map<string, ReversibleShare[]>();
  for (const row of rows) {
    const key =
      typeof row.cycleOrdinal === "number" ? `payee:${row.payee}` : row.id;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  const allocate = (
    into: Map<string, number>,
    from: readonly ReversibleShare[],
    paise: number,
  ) => {
    let left = paise;
    for (const a of allocateCycleClawback([...from], paise)) {
      into.set(a.id, a.absorbPaise);
      left -= a.absorbPaise;
    }
    return left;
  };
  for (const group of groups.values()) {
    const target = Math.max(0, targetOf(group) - keptPaiseOf(kept, group));
    if (target <= 0) continue;
    if (!miss) {
      allocate(take, group, target);
      continue;
    }
    const sent = group.filter((r) => r.sentAt !== null);
    const alreadyKept = new Set(kept.map((k) => k.shareId));
    const free = sent.filter((r) => !alreadyKept.has(r.id));
    const unsent = group.filter((r) => r.sentAt === null);
    const left = paidWhenVoided(group, miss, keptPaiseOf(kept, group))
      ? target
      : allocate(take, unsent, target);
    if (left > 0) allocate(keep, free.length > 0 ? free : sent, left);
  }
  return { take, keep };
}

/** Whether the bank already had this session's pay when it was voided: shares pay the standing sessions in the order they ended. */
function paidWhenVoided(
  group: readonly ReversibleShare[],
  miss: PlatformMiss,
  keptPaise: number,
): boolean {
  if (group.every((r) => typeof r.cycleOrdinal !== "number")) {
    return group.some((r) => r.sentAt !== null);
  }
  const unit = Math.floor(
    group.reduce((sum, r) => sum + r.expertSharePaise, 0) /
      Math.max(1, miss.sessionsSold),
  );
  const sentPaise = group
    .filter((r) => r.sentAt !== null && r.sentAt <= miss.voidedAt)
    .reduce((sum, r) => sum + r.expertSharePaise - r.refundedSharePaise, 0);
  return sentPaise - keptPaise >= (miss.heldBefore + 1) * unit;
}
