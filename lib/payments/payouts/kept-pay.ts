/**
 * Pay the bank already had for a session the platform's own problem voided: the refund leaves it with its payee and
 * the platform bears it. One journal per refund and share says so (`kept-pay:<refund>:<share>`), and every later
 * reversal and every date reads it, so the share is neither clawed back nor counted for another session.
 */
import { postLedgerTxn } from "@/lib/payments/ledger/post";
import { sumPaise } from "@/lib/payments/utils/money";
import type { Tx } from "@/lib/prisma";
import { isUnsentPayout } from "./unsent-payout";
import { allocateCycleClawback, type ClawbackRow } from "./earnings-reversal";

export const KEPT_PAY_KEY_PREFIX = "kept-pay:";
const RETURNED_KEY_PREFIX = "kept-pay-returned:";
/** The bank confirmed the payout after all, so the platform bears the part again; then it handed that back too. */
const AGAIN_KEY_PREFIX = "kept-pay-again:";
const AGAIN_RETURNED_KEY_PREFIX = "kept-pay-again-returned:";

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

/** Every share a refund ever left with its payee, handed back or not: a paisa rounding leaves on one pays for no session. */
export async function shareIdsEverKept(
  tx: Pick<Tx, "ledgerTransaction">,
  paymentIds: readonly string[],
): Promise<Set<string>> {
  const rows = await tx.ledgerTransaction.findMany({
    where: {
      paymentId: { in: [...paymentIds] },
      idempotencyKey: { startsWith: KEPT_PAY_KEY_PREFIX },
    },
    select: { idempotencyKey: true },
  });
  return new Set(
    rows.map((r) =>
      r.idempotencyKey.slice(r.idempotencyKey.lastIndexOf(":") + 1),
    ),
  );
}

/** What the platform bears of these shares together. */
export const keptPaiseOf = (
  kept: readonly KeptPay[],
  shares: readonly { id: string }[],
): number =>
  kept
    .filter((k) => shares.some((s) => s.id === k.shareId))
    .reduce((sum, k) => sum + k.paise, 0);

/** The rows as a reversal may still draw on them: what the platform bears of each counts as given back. */
export const lessKept = <T extends { id: string; refundedSharePaise: number }>(
  rows: readonly T[],
  kept: readonly KeptPay[],
): T[] =>
  rows.map((r) => ({
    ...r,
    refundedSharePaise: r.refundedSharePaise + keptPaiseOf(kept, [r]),
  }));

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

/** Payout `payoutId` paid nobody, so a share it carried is no longer kept: `applied` of it leaves the payee's payable, and the platform's cost ends. */
export async function postKeptPayReturned(
  tx: Tx,
  kept: KeptPay,
  payee:
    | { kind: "EXPERT_PAYABLE"; expertProfileId: string }
    | { kind: "ORG_PAYABLE"; organizationId: string },
  applied: number,
  payoutId: string,
): Promise<void> {
  if (applied <= 0) return;
  await postLedgerTxn(tx, {
    idempotencyKey: `${RETURNED_KEY_PREFIX}${kept.refundId}:${kept.shareId}`,
    kind: "REFUND",
    paymentId: kept.paymentId,
    payoutId,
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

/** Posts the mirror of each of the payout's journals under `from`, under `to`; answers their paise. */
async function mirrorPayoutJournals(
  tx: Tx,
  payoutId: string,
  from: string,
  to: string,
): Promise<number> {
  const rows = await tx.ledgerTransaction.findMany({
    relationLoadStrategy: "join",
    where: { payoutId, idempotencyKey: { startsWith: from } },
    orderBy: { idempotencyKey: "asc" },
    select: {
      idempotencyKey: true,
      paymentId: true,
      entries: {
        select: {
          direction: true,
          amountPaise: true,
          account: {
            select: { kind: true, expertProfileId: true, organizationId: true },
          },
        },
      },
    },
  });
  let total = 0;
  for (const row of rows) {
    await postLedgerTxn(tx, {
      idempotencyKey: `${to}${row.idempotencyKey.slice(from.length)}`,
      kind: "REFUND",
      paymentId: row.paymentId,
      payoutId,
      postings: row.entries.map(({ account, direction, amountPaise }) => ({
        account,
        direction:
          direction === "DEBIT" ? ("CREDIT" as const) : ("DEBIT" as const),
        amountPaise: sumPaise(amountPaise),
      })),
    });
    total += row.entries
      .filter((e) => e.direction === "DEBIT")
      .reduce((sum, e) => sum + sumPaise(e.amountPaise), 0);
  }
  return total;
}

/**
 * The bank confirmed a payout already marked failed. The shares it handed back stay reversed, so the platform pays the
 * part it had left with the payee into their payable again; answers that part, which is no debt of theirs.
 */
export const bearKeptPayAgain = (tx: Tx, payoutId: string): Promise<number> =>
  mirrorPayoutJournals(tx, payoutId, RETURNED_KEY_PREFIX, AGAIN_KEY_PREFIX);

/** The bank handed that confirmed payout back too: the platform's cost ends. */
export const endKeptPayAgain = (tx: Tx, payoutId: string): Promise<number> =>
  mirrorPayoutJournals(
    tx,
    payoutId,
    AGAIN_KEY_PREFIX,
    AGAIN_RETURNED_KEY_PREFIX,
  );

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
    for (const a of allocateCycleClawback(lessKept(from, kept), paise)) {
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
    const rest = left > 0 ? allocate(keep, free, left) : 0;
    if (rest > 0) {
      allocate(
        keep,
        sent.filter((r) => alreadyKept.has(r.id)),
        rest,
      );
    }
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
