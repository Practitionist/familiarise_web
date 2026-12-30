/**
 * Recovers post-payout clawbacks from the payee's next payouts.
 *
 * A refund or lost dispute that lands after a payee was paid leaves them owing
 * the platform: on the expert rail that balance sits on
 * EXPERT_RECEIVABLE, on the org rail it is the net of the `clawback:*`
 * journals on the org's ORG_PAYABLE (booked against ORG_RECEIVABLE). When a
 * payout is built, the outstanding balance is netted from it, the remainder
 * carries to the next payout, and the TDS base is untouched: the payout row
 * keeps its gross amount and the recovery lives only in the ledger, under one
 * key per payout.
 *
 * A recovery attached to a payout that later fails, is cancelled or is
 * reversed is released (re-opened) in the transaction that makes that move. A
 * failed payout the gateway then confirms was sent net of it, so it is taken again.
 * At the expert send, the part of a recovery that tax and the payout minimum
 * leave no room for is released back to the debt.
 */

import {
  PayoutStatus,
  type LedgerAccountKind,
  type LedgerDirection,
  type LedgerTransactionKind,
} from "@prisma/client";
import type { PrismaLike, Tx } from "@/lib/prisma";
import {
  ledgerAccountId,
  ledgerBalancePaise,
  postLedgerTxn,
  type AccountRef,
  type Posting,
} from "@/lib/payments/ledger/post";
import { sumPaise } from "@/lib/payments/utils/money";
import { stageClawbackNotice } from "./clawback-notifications";
import { GIVEN_SESSION_PAY_KEY_PREFIX } from "./session-pay-keys";

/** The org clawback journal `clawback:<driver>:<payoutId>[:<orgEarningsId>]` written by the reversal engine. */
export const ORG_CLAWBACK_KEY_PREFIX = "clawback:";
export const CLAWBACK_RECOVERY_KEY_PREFIX = "clawback-recovery:";
export const CLAWBACK_RECOVERY_RELEASE_KEY_PREFIX =
  "clawback-recovery-release:";
export const CLAWBACK_RECOVERY_RETAKE_KEY_PREFIX = "clawback-recovery-retake:";
export const CLAWBACK_VOID_KEY_PREFIX = "clawback-void:";
/** `expert-debt-repayment:<expertProfileId>:<UTR>`: the expert's bank transfer an administrator recorded. */
export const EXPERT_DEBT_REPAYMENT_KEY_PREFIX = "expert-debt-repayment:";
/** `expert-debt-write-off:<uuid>`: part or all of a debt an administrator cancelled. */
export const EXPERT_DEBT_WRITE_OFF_KEY_PREFIX = "expert-debt-write-off:";

/** Every bank-fee journal's key starts with this: charged, moved or given back. */
export const DISPUTE_FEE_KEY_FAMILY = "dispute-fee";
/** `dispute-fee-sent:<payeeId>:<UTR>`: staff's bank transfer of fees a payee had paid and the bank gave back. */
export const DISPUTE_FEE_SENT_KEY_PREFIX = `${DISPUTE_FEE_KEY_FAMILY}-sent:`;

/** What one journal did to what a payee owes. */
export type ReceivableJournalKind =
  | "OWED"
  | "RECOVERED"
  | "RELEASED"
  | "VOIDED"
  | "REPAID"
  | "WRITTEN_OFF"
  | "SENT";

/**
 * Names one journal on a payee's receivable by its key, and by direction for a key no prefix names: on the
 * expert rail a receivable debit is owed and a credit recovered; the org twin credits ORG_PAYABLE when owed.
 */
export function classifyReceivableJournal(
  key: string,
  direction: LedgerDirection,
  rail: ClawbackPayee["rail"],
): ReceivableJournalKind {
  if (key.startsWith(CLAWBACK_RECOVERY_RELEASE_KEY_PREFIX)) return "RELEASED";
  if (key.startsWith(CLAWBACK_RECOVERY_KEY_PREFIX)) return "RECOVERED";
  if (key.startsWith(CLAWBACK_RECOVERY_RETAKE_KEY_PREFIX)) return "RECOVERED";
  if (key.startsWith(CLAWBACK_VOID_KEY_PREFIX)) return "VOIDED";
  if (key.startsWith(EXPERT_DEBT_REPAYMENT_KEY_PREFIX)) return "REPAID";
  if (key.startsWith(EXPERT_DEBT_WRITE_OFF_KEY_PREFIX)) return "WRITTEN_OFF";
  if (key.replace(/^clawback:/, "").startsWith(DISPUTE_FEE_SENT_KEY_PREFIX)) {
    return "SENT";
  }
  if (rail === "EXPERT") return direction === "DEBIT" ? "OWED" : "RECOVERED";
  return direction === "CREDIT" ? "OWED" : "RECOVERED";
}

/** What drove a debt, read from its `clawback:<driver>:<payoutId>` or `dispute-fee…` key, which an organisation's twin prefixes. */
export function clawbackDriverOf(
  key: string,
): "REFUND" | "DISPUTE" | "DISPUTE_FEE" | "SHORTFALL" | null {
  if (key.startsWith(DISPUTE_FEE_KEY_FAMILY)) return "DISPUTE_FEE";
  if (!key.startsWith(ORG_CLAWBACK_KEY_PREFIX)) return null;
  const driver = key.slice(ORG_CLAWBACK_KEY_PREFIX.length);
  if (driver.startsWith(DISPUTE_FEE_KEY_FAMILY)) return "DISPUTE_FEE";
  if (driver.startsWith("shortfall:")) return "SHORTFALL";
  if (driver.startsWith("dispute:")) return "DISPUTE";
  return "REFUND";
}

/** Payout statuses whose recovery no longer stands. */
export const RECOVERY_RELEASING_STATUSES: PayoutStatus[] = [
  PayoutStatus.FAILED,
  PayoutStatus.CANCELLED,
  PayoutStatus.REVERSED,
];

export type ClawbackPayee =
  | { rail: "EXPERT"; expertProfileId: string }
  | { rail: "ORG"; organizationId: string };

export function clawbackRecoveryKey(payoutId: string): string {
  return `${CLAWBACK_RECOVERY_KEY_PREFIX}${payoutId}`;
}

export function clawbackRecoveryReleaseKey(payoutId: string): string {
  return `${CLAWBACK_RECOVERY_RELEASE_KEY_PREFIX}${payoutId}`;
}

/** Every recovery journal key starts with this, whatever the move. */
const RECOVERY_JOURNAL_FAMILY = "clawback-recovery";

/** `clawback-recovery-release:<payoutId>:send:<n>`: part of a recovery released at the send. */
function sendReleaseKeyPrefix(payoutId: string): string {
  return `${CLAWBACK_RECOVERY_RELEASE_KEY_PREFIX}${payoutId}:send:`;
}

/** A recovery journal's paise as it counts toward what the payout recovered: a release counts against. */
function signedRecoveryPaise(key: string, debitPaise: number): number {
  return key.startsWith(CLAWBACK_RECOVERY_RELEASE_KEY_PREFIX)
    ? -debitPaise
    : debitPaise;
}

/** Every journal one payout's recovery can have, in the order they can post: taken, released, taken again, released again. */
function recoveryJournalKeys(payoutId: string): string[] {
  return [
    clawbackRecoveryKey(payoutId),
    clawbackRecoveryReleaseKey(payoutId),
    `${CLAWBACK_RECOVERY_RETAKE_KEY_PREFIX}${payoutId}`,
    `${CLAWBACK_RECOVERY_RELEASE_KEY_PREFIX}${payoutId}:retake`,
  ];
}

export function payableAccount(payee: ClawbackPayee): AccountRef {
  return payee.rail === "EXPERT"
    ? {
        kind: "EXPERT_PAYABLE",
        expertProfileId: payee.expertProfileId,
      }
    : { kind: "ORG_PAYABLE", organizationId: payee.organizationId };
}

/** The account a recovery credits: the payee's receivable the clawback debited. */
export function receivableAccount(payee: ClawbackPayee): AccountRef {
  return payee.rail === "EXPERT"
    ? {
        kind: "EXPERT_RECEIVABLE",
        expertProfileId: payee.expertProfileId,
      }
    : { kind: "ORG_RECEIVABLE", organizationId: payee.organizationId };
}

/** Journals that move the org rail's clawback balance on ORG_PAYABLE. */
export const ORG_CLAWBACK_KEY_FILTER = {
  OR: [
    ORG_CLAWBACK_KEY_PREFIX,
    CLAWBACK_RECOVERY_KEY_PREFIX,
    CLAWBACK_RECOVERY_RELEASE_KEY_PREFIX,
    CLAWBACK_RECOVERY_RETAKE_KEY_PREFIX,
    CLAWBACK_VOID_KEY_PREFIX,
  ].map((prefix) => ({ idempotencyKey: { startsWith: prefix } })),
};

/** Paise the payee still owes back, read from the ledger; never negative. */
export async function outstandingClawbackPaise(
  db: PrismaLike,
  payee: ClawbackPayee,
): Promise<number> {
  return Math.max(0, await clawbackBalancePaise(db, payee));
}

/** The same with its sign: below zero, the payee has paid more than they owe and the platform owes them. */
export async function clawbackBalancePaise(
  db: PrismaLike,
  payee: ClawbackPayee,
): Promise<number> {
  if (payee.rail === "EXPERT") {
    return ledgerBalancePaise(db, receivableAccount(payee));
  }
  const rows = await db.ledgerEntry.groupBy({
    by: ["direction"],
    where: {
      accountId: ledgerAccountId(payableAccount(payee)),
      transaction: ORG_CLAWBACK_KEY_FILTER,
    },
    _sum: { amountPaise: true },
  });
  let owed = 0;
  for (const r of rows) {
    const paise = sumPaise(r._sum.amountPaise);
    owed += r.direction === "CREDIT" ? paise : -paise;
  }
  return owed;
}

/**
 * The most a payout of `payablePaise` may give up to recovery: everything but the payout minimum and the
 * room its withholding may still take (0 once the withholding is already deducted), never below 0.
 */
export function recoverablePaise(
  payablePaise: number,
  minimumPayoutPaise: number,
  withholdingRoomPaise: number,
): number {
  return Math.max(
    0,
    payablePaise - minimumPayoutPaise - Math.max(withholdingRoomPaise, 0),
  );
}

/** Amount recovered on each payout, net of any release; absent ids recovered nothing. */
export async function clawbackRecoveredByPayout(
  db: PrismaLike,
  payoutIds: string[],
): Promise<Map<string, number>> {
  const recovered = new Map<string, number>();
  if (payoutIds.length === 0) return recovered;
  const txns = await db.ledgerTransaction.findMany({
    where: {
      payoutId: { in: payoutIds },
      idempotencyKey: { startsWith: RECOVERY_JOURNAL_FAMILY },
    },
    select: {
      idempotencyKey: true,
      payoutId: true,
      entries: { where: { direction: "DEBIT" }, select: { amountPaise: true } },
    },
  });
  for (const t of txns) {
    if (!t.payoutId) continue;
    const paise = t.entries.reduce((s, e) => s + sumPaise(e.amountPaise), 0);
    const signed = signedRecoveryPaise(t.idempotencyKey, paise);
    recovered.set(t.payoutId, (recovered.get(t.payoutId) ?? 0) + signed);
  }
  for (const [id, paise] of recovered) recovered.set(id, Math.max(0, paise));
  return recovered;
}

/** Amount recovered on one payout, net of any release; 0 when none. */
export async function clawbackRecoveredPaise(
  db: PrismaLike,
  payoutId: string,
): Promise<number> {
  return (await clawbackRecoveredByPayout(db, [payoutId])).get(payoutId) ?? 0;
}

const MIRRORED_TXN_SELECT = {
  idempotencyKey: true,
  kind: true,
  entries: {
    select: {
      direction: true,
      amountPaise: true,
      account: {
        select: {
          kind: true,
          organizationId: true,
          expertProfileId: true,
        },
      },
    },
  },
} as const;

interface MirroredTxn {
  kind: LedgerTransactionKind;
  entries: Array<{
    direction: LedgerDirection;
    amountPaise: number | bigint;
    account: {
      kind: LedgerAccountKind;
      organizationId: string | null;
      expertProfileId: string | null;
    };
  }>;
}

/** Every entry of `txn` with its direction flipped. */
function mirrorPostings(txn: MirroredTxn): Posting[] {
  return txn.entries.map((e): Posting => ({
    account: {
      kind: e.account.kind,
      organizationId: e.account.organizationId,
      expertProfileId: e.account.expertProfileId,
    },
    direction: e.direction === "DEBIT" ? "CREDIT" : "DEBIT",
    amountPaise: sumPaise(e.amountPaise),
  }));
}

function debitPaise(txn: MirroredTxn): number {
  return txn.entries
    .filter((e) => e.direction === "DEBIT")
    .reduce((s, e) => s + sumPaise(e.amountPaise), 0);
}

/** One payout's recovery journals: the last one on its ladder, where that sits, what it nets to, and its send releases. */
async function readRecoveryJournals(tx: PrismaLike, payoutId: string) {
  const txns = await tx.ledgerTransaction.findMany({
    where: {
      payoutId,
      idempotencyKey: { startsWith: RECOVERY_JOURNAL_FAMILY },
    },
    select: MIRRORED_TXN_SELECT,
  });
  const keys = recoveryJournalKeys(payoutId);
  const position =
    txns.filter((t) => keys.includes(t.idempotencyKey)).length - 1;
  return {
    last: txns.find((t) => t.idempotencyKey === keys[position]),
    nextKey: keys[position + 1],
    // Taken journals sit at even positions, releases at odd ones.
    lastIs: position % 2 === 0 ? ("taken" as const) : ("released" as const),
    netPaise: txns.reduce(
      (s, t) => s + signedRecoveryPaise(t.idempotencyKey, debitPaise(t)),
      0,
    ),
    sendReleases: txns.filter((t) =>
      t.idempotencyKey.startsWith(sendReleaseKeyPrefix(payoutId)),
    ).length,
  };
}

/** Posts a payout's next recovery journal, the mirror of its last one, when that one is `last`'s kind. */
async function mirrorLastRecovery(
  tx: PrismaLike,
  payoutId: string,
  last: "taken" | "released",
): Promise<void> {
  const journals = await readRecoveryJournals(tx, payoutId);
  const recovery = journals.last;
  if (!recovery || !journals.nextKey || journals.lastIs !== last) return;
  // A release gives back what the payout still recovers; a retake takes back that release.
  const paise = last === "taken" ? journals.netPaise : debitPaise(recovery);
  if (paise <= 0) return;
  const posted = await postLedgerTxn(tx, {
    idempotencyKey: journals.nextKey,
    kind: recovery.kind,
    payoutId,
    description:
      last === "taken"
        ? `Clawback recovery released: payout ${payoutId} did not complete`
        : `Clawback recovered from payout ${payoutId}, confirmed after it was marked failed`,
    postings: mirrorPostings(recovery).map((p) => ({
      ...p,
      amountPaise: paise,
    })),
  });
  const payee = payeeOf(recovery);
  if (!posted.created || !payee) return;
  await stageClawbackNotice(tx, {
    payee,
    payoutId,
    journalId: posted.transactionId,
    event: last === "taken" ? "OFFSET_RELEASED" : "OFFSET_RESERVED",
    amountPaise: paise,
  });
}

/**
 * Releases back to the debt the part of a payout's recovery above `keepPaise`, so the payout recovers at most
 * that. Call in the send's staging transaction; a no-op when the recovery is already within it.
 */
export async function releaseClawbackRecoveryAbove(
  tx: PrismaLike,
  payoutId: string,
  keepPaise: number,
): Promise<void> {
  const journals = await readRecoveryJournals(tx, payoutId);
  const paise = journals.netPaise - Math.max(0, keepPaise);
  if (!journals.last || journals.lastIs !== "taken" || paise <= 0) return;
  await postLedgerTxn(tx, {
    idempotencyKey: `${sendReleaseKeyPrefix(payoutId)}${journals.sendReleases}`,
    kind: journals.last.kind,
    payoutId,
    description: `Clawback recovery reduced at the send of payout ${payoutId}: tax and the payout minimum come first`,
    postings: mirrorPostings(journals.last).map((p) => ({
      ...p,
      amountPaise: paise,
    })),
  });
}

/**
 * Re-opens the clawback recovered on a payout that did not complete, by
 * mirroring its recovery journal. Idempotent; a no-op when nothing was
 * recovered. Call in the transaction that moves the payout to FAILED,
 * CANCELLED or REVERSED, after any reversal journal that reads the recovery.
 */
export async function releaseClawbackRecovery(
  tx: PrismaLike,
  payoutId: string,
): Promise<void> {
  await mirrorLastRecovery(tx, payoutId, "taken");
}

/**
 * Takes a released recovery again, in full, for a FAILED payout the gateway
 * confirms: the cash left net of it. Idempotent. Where a later payout already
 * recovered the same debt, the payee's balance goes into credit.
 */
export async function retakeClawbackRecovery(
  tx: PrismaLike,
  payoutId: string,
): Promise<void> {
  await mirrorLastRecovery(tx, payoutId, "released");
}

/** The payee whose payable a recovery journal debited. */
function payeeOf(txn: MirroredTxn): ClawbackPayee | null {
  for (const { account } of txn.entries) {
    if (account.expertProfileId) {
      return {
        rail: "EXPERT",
        expertProfileId: account.expertProfileId,
      };
    }
    if (account.organizationId) {
      return { rail: "ORG", organizationId: account.organizationId };
    }
  }
  return null;
}

/** Where a payee's debt lives, and the side that raises it: receivable debits, or clawback-journal credits on ORG_PAYABLE. */
function debtEntries(payee: ClawbackPayee) {
  return payee.rail === "EXPERT"
    ? {
        where: { accountId: ledgerAccountId(receivableAccount(payee)) },
        raisedBy: "DEBIT" as const,
      }
    : {
        where: {
          accountId: ledgerAccountId(payableAccount(payee)),
          transaction: ORG_CLAWBACK_KEY_FILTER,
        },
        raisedBy: "CREDIT" as const,
      };
}

/** Every move of what a payee owes, oldest first; `paise` is above zero when it raises the debt. */
export async function readDebtMoves(
  db: PrismaLike,
  payee: ClawbackPayee,
): Promise<{ key: string; paise: number; at: Date }[]> {
  const { where, raisedBy } = debtEntries(payee);
  const entries = await db.ledgerEntry.findMany({
    relationLoadStrategy: "join",
    where,
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: {
      direction: true,
      amountPaise: true,
      createdAt: true,
      transaction: { select: { idempotencyKey: true } },
    },
  });
  return entries.map((e) => ({
    key: e.transaction.idempotencyKey,
    paise: (e.direction === raisedBy ? 1 : -1) * sumPaise(e.amountPaise),
    at: e.createdAt,
  }));
}

/**
 * Voids the still-unrecovered part of each clawback raised against a payout
 * the bank returned: its earnings reopen net of the refund, so that part would
 * net twice. Later payouts are taken to recover the oldest debts first.
 * Returns what is voided and what had already been recovered and stays booked.
 */
export async function voidClawbacksRaisedOnPayout(
  tx: PrismaLike,
  input: { payoutId: string } & (
    { expertProfileId: string } | { organizationId: string }
  ),
): Promise<{ voidedPaise: number; alreadyRecoveredPaise: number }> {
  const { payoutId } = input;
  const raised = await tx.ledgerTransaction.findMany({
    where: {
      payoutId,
      idempotencyKey: { startsWith: ORG_CLAWBACK_KEY_PREFIX },
    },
    select: { id: true, ...MIRRORED_TXN_SELECT },
  });
  if (raised.length === 0) return { voidedPaise: 0, alreadyRecoveredPaise: 0 };
  // A corrected ruling may have lifted these debts already, so nothing of that is owed back here.
  const lifted = await tx.ledgerTransaction.findMany({
    where: {
      payoutId,
      idempotencyKey: {
        startsWith: `${CLAWBACK_VOID_KEY_PREFIX}${GIVEN_SESSION_PAY_KEY_PREFIX}`,
      },
    },
    select: MIRRORED_TXN_SELECT,
  });
  const liftedPaise = lifted.reduce((sum, txn) => sum + debitPaise(txn), 0);

  const payee: ClawbackPayee =
    "expertProfileId" in input
      ? { rail: "EXPERT", expertProfileId: input.expertProfileId }
      : { rail: "ORG", organizationId: input.organizationId };
  const balance = await outstandingClawbackPaise(tx, payee);
  const owed = debtEntries(payee);
  const debits = await tx.ledgerEntry.findMany({
    where: { ...owed.where, direction: owed.raisedBy },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { transactionId: true, amountPaise: true },
  });

  let voidedPaise = 0;
  let alreadyRecoveredPaise = 0;
  let firstVoidId: string | null = null;
  let newlyVoidedPaise = 0;
  for (const txn of raised) {
    const at = debits.findIndex((d) => d.transactionId === txn.id);
    const raisedPaise = at === -1 ? 0 : sumPaise(debits[at].amountPaise);
    const laterPaise = debits
      .slice(at + 1)
      .reduce((s, d) => s + sumPaise(d.amountPaise), 0);
    const uniform = txn.entries.every(
      (e) => sumPaise(e.amountPaise) === raisedPaise,
    );
    const voidPaise = uniform
      ? Math.min(raisedPaise, Math.max(0, balance - laterPaise))
      : 0;
    alreadyRecoveredPaise += raisedPaise - voidPaise;
    if (voidPaise <= 0) continue;
    voidedPaise += voidPaise;
    const posted = await postLedgerTxn(tx, {
      idempotencyKey: `${CLAWBACK_VOID_KEY_PREFIX}${txn.idempotencyKey}`,
      kind: txn.kind,
      payoutId,
      description: `Clawback voided: payout ${payoutId} was reversed by the bank`,
      postings: mirrorPostings(txn).map((p) => ({
        ...p,
        amountPaise: voidPaise,
      })),
    });
    if (posted.created) {
      firstVoidId ??= posted.transactionId;
      newlyVoidedPaise += voidPaise;
    }
  }
  // One notice per returned payout, never per voided journal.
  if (firstVoidId) {
    await stageClawbackNotice(tx, {
      payee,
      payoutId,
      journalId: firstVoidId,
      event: "VOIDED",
      amountPaise: newlyVoidedPaise,
    });
  }
  return {
    voidedPaise,
    alreadyRecoveredPaise: Math.max(0, alreadyRecoveredPaise - liftedPaise),
  };
}

/**
 * Nets the payee's outstanding clawback from a payout being built, inside its
 * creation transaction. Returns the paise recovered (0 when nothing is owed).
 */
export async function recoverClawbackOnPayout(
  tx: Tx,
  input: { payee: ClawbackPayee; payoutId: string; recoverablePaise: number },
): Promise<number> {
  if (input.recoverablePaise <= 0) return 0;
  const outstanding = await outstandingClawbackPaise(tx, input.payee);
  const recovered = Math.min(outstanding, input.recoverablePaise);
  if (recovered <= 0) return 0;
  const posted = await postLedgerTxn(tx, {
    idempotencyKey: clawbackRecoveryKey(input.payoutId),
    kind: input.payee.rail === "EXPERT" ? "PAYOUT" : "ORG_PAYOUT",
    payoutId: input.payoutId,
    description: `Clawback recovered from payout ${input.payoutId}`,
    postings: [
      {
        account: payableAccount(input.payee),
        direction: "DEBIT",
        amountPaise: recovered,
      },
      {
        account: receivableAccount(input.payee),
        direction: "CREDIT",
        amountPaise: recovered,
      },
    ],
  });
  if (posted.created) {
    await stageClawbackNotice(tx, {
      payee: input.payee,
      payoutId: input.payoutId,
      journalId: posted.transactionId,
      event: "OFFSET_RESERVED",
      amountPaise: recovered,
    });
  }
  return recovered;
}
