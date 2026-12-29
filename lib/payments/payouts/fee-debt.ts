/**
 * A bank's dispute fee as a debt of whoever bears it, an expert or an organisation, and the way back: a fee that no
 * longer stands is voided under the key that raised it, and what the payee had already paid of it is theirs until
 * staff send it by bank transfer and record that here. An expert's debt is one journal on EXPERT_RECEIVABLE. An
 * organisation's takes the fee from ORG_PAYABLE and moves it to ORG_RECEIVABLE under a `clawback:` twin, which is how
 * every debt its payouts recover is booked.
 */
import type { Tx, PrismaLike } from "@/lib/prisma";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { disputeFeeSentMessage } from "@/lib/dashboard/payout-failure-words";
import {
  LedgerReplayConflictError,
  postLedgerTxn,
  type AccountRef,
} from "@/lib/payments/ledger/post";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";
import { formatCurrencyAmount } from "@/utils/formatting";
import { stageClawbackNotice } from "./clawback-notifications";
import {
  CLAWBACK_VOID_KEY_PREFIX,
  DISPUTE_FEE_KEY_FAMILY,
  DISPUTE_FEE_SENT_KEY_PREFIX,
  ORG_CLAWBACK_KEY_PREFIX,
  payableAccount,
  readDebtMoves,
  receivableAccount,
  type ClawbackPayee,
} from "./clawback-recovery";

interface FeeJournal {
  payee: ClawbackPayee;
  /** The key of the journal that raises the debt. */
  key: string;
  amountPaise: number;
  /** The other side: where the fee was paid from, or goes back to. */
  other: AccountRef;
  description: string;
  paymentId: string | null;
  /** The key is a person's own words, so reusing it is their mistake, not a fault to report. */
  replayConflictExpected?: boolean;
}

const payeeIdOf = (payee: ClawbackPayee) =>
  payee.rail === "EXPERT" ? payee.expertProfileId : payee.organizationId;

/** One balanced fee journal; answers its id when this call posted it. */
export async function postFeeJournal(
  tx: Tx,
  journal: Omit<FeeJournal, "payee" | "other"> & {
    debit: AccountRef;
    credit: AccountRef;
  },
): Promise<string | null> {
  const { amountPaise, debit, credit } = journal;
  const posted = await postLedgerTxn(
    tx,
    {
      idempotencyKey: journal.key,
      kind: "DISPUTE_FEE",
      paymentId: journal.paymentId,
      description: journal.description,
      postings: [
        { account: debit, direction: "DEBIT", amountPaise },
        { account: credit, direction: "CREDIT", amountPaise },
      ],
    },
    { replayConflictExpected: journal.replayConflictExpected ?? false },
  );
  return posted.created ? posted.transactionId : null;
}

/** The payee owes it: `Dr receivable / Cr other`. Answers the receivable's journal when this call posted it. */
export async function raiseFeeDebt(
  tx: Tx,
  { payee, other, ...journal }: FeeJournal,
): Promise<string | null> {
  const receivable = receivableAccount(payee);
  if (payee.rail === "EXPERT") {
    return postFeeJournal(tx, { ...journal, debit: receivable, credit: other });
  }
  const payable = payableAccount(payee);
  await postFeeJournal(tx, { ...journal, debit: payable, credit: other });
  return postFeeJournal(tx, {
    ...journal,
    key: `${ORG_CLAWBACK_KEY_PREFIX}${journal.key}`,
    debit: receivable,
    credit: payable,
  });
}

/** They no longer owe it: `Dr other / Cr receivable`, voided under `key` so the age of what is left reads right. */
export async function liftFeeDebt(
  tx: Tx,
  { payee, other, ...journal }: FeeJournal,
): Promise<string | null> {
  const receivable = receivableAccount(payee);
  if (payee.rail === "EXPERT") {
    return postFeeJournal(tx, {
      ...journal,
      key: `${CLAWBACK_VOID_KEY_PREFIX}${journal.key}`,
      debit: other,
      credit: receivable,
    });
  }
  const payable = payableAccount(payee);
  await postFeeJournal(tx, {
    ...journal,
    key: `${DISPUTE_FEE_KEY_FAMILY}-lifted:${journal.key}`,
    debit: other,
    credit: payable,
  });
  return postFeeJournal(tx, {
    ...journal,
    key: `${CLAWBACK_VOID_KEY_PREFIX}${ORG_CLAWBACK_KEY_PREFIX}${journal.key}`,
    debit: payable,
    credit: receivable,
  });
}

const VOIDED_FEE_KEYS = [
  `${CLAWBACK_VOID_KEY_PREFIX}${DISPUTE_FEE_KEY_FAMILY}`,
  `${CLAWBACK_VOID_KEY_PREFIX}${ORG_CLAWBACK_KEY_PREFIX}${DISPUTE_FEE_KEY_FAMILY}`,
];
const SENT_FEE_KEYS = [
  DISPUTE_FEE_SENT_KEY_PREFIX,
  `${ORG_CLAWBACK_KEY_PREFIX}${DISPUTE_FEE_SENT_KEY_PREFIX}`,
];

const startsWithAny = (key: string, prefixes: readonly string[]) =>
  prefixes.some((prefix) => key.startsWith(prefix));

/** What of a payee's lifted fees they had already paid, and staff have not sent back. */
export interface FeeCredit {
  unsentPaise: number;
  /** The figure staff send now: it shrinks when another debt uses the money. */
  duePaise: number;
  since: Date | null;
}

/** Replays the payee's debt in order: a lifted fee is theirs only for the part that took them below owing nothing. */
export async function readFeeCredit(
  db: PrismaLike,
  payee: ClawbackPayee,
): Promise<FeeCredit> {
  let balancePaise = 0;
  let unsentPaise = 0;
  let since: Date | null = null;
  for (const { key, paise, at } of await readDebtMoves(db, payee)) {
    const paidBefore = Math.max(0, -balancePaise);
    balancePaise += paise;
    if (startsWithAny(key, VOIDED_FEE_KEYS)) {
      const theirs = Math.max(0, -balancePaise) - paidBefore;
      unsentPaise += theirs;
      if (theirs > 0) since = at;
    } else if (startsWithAny(key, SENT_FEE_KEYS)) {
      unsentPaise -= paise;
    }
  }
  return {
    unsentPaise,
    duePaise: Math.max(0, Math.min(unsentPaise, -balancePaise)),
    since,
  };
}

/** Every payee a lifted fee was taken off, for the list of what staff must send. */
export async function payeesOfLiftedFees(
  db: PrismaLike,
): Promise<ClawbackPayee[]> {
  const fees = await db.disputeFee.findMany({
    relationLoadStrategy: "join",
    where: { OR: [{ reversedAt: { not: null } }, { movedAt: { not: null } }] },
    select: { phase: true, dispute: { select: { disputeId: true } } },
  });
  if (fees.length === 0) return [];
  const keys = fees.flatMap(({ phase, dispute }) =>
    ["", "-moved"].flatMap((step) =>
      VOIDED_FEE_KEYS.map(
        (prefix) => `${prefix}${step}:${dispute.disputeId}:${phase}`,
      ),
    ),
  );
  const entries = await db.ledgerEntry.findMany({
    relationLoadStrategy: "join",
    where: {
      direction: "CREDIT",
      transaction: { idempotencyKey: { in: keys } },
    },
    select: {
      account: { select: { expertProfileId: true, organizationId: true } },
    },
  });
  const payees = new Map<string, ClawbackPayee>();
  for (const { account } of entries) {
    const { expertProfileId, organizationId } = account;
    if (expertProfileId) {
      payees.set(expertProfileId, { rail: "EXPERT", expertProfileId });
    } else if (organizationId) {
      payees.set(organizationId, { rail: "ORG", organizationId });
    }
  }
  return [...payees.values()];
}

/**
 * Staff's own bank transfer of what {@link readFeeCredit} said was due: `Dr receivable / Cr CASH`, once per bank
 * reference and never more in total than they had paid. The money has left, so an amount another debt used in the
 * meantime is recorded all the same, and that debt stands again.
 */
export async function recordFeeSentTx(
  tx: Tx,
  sent: {
    payee: ClawbackPayee;
    amountPaise: number;
    bankReference: string;
    sentOn: string;
  },
): Promise<{
  status: "recorded" | "replayed";
  dueBeforePaise: number;
  dueAfterPaise: number;
}> {
  const { payee, amountPaise } = sent;
  const reference = sent.bankReference.trim().toUpperCase();
  const key = `${DISPUTE_FEE_SENT_KEY_PREFIX}${payeeIdOf(payee)}:${reference}`;
  const before = await readFeeCredit(tx, payee);
  const known = await tx.ledgerTransaction.findUnique({
    where: { idempotencyKey: key },
    select: { id: true },
  });
  if (!known && before.unsentPaise <= 0) {
    throw new OpsRefusal(
      "NOTHING_TO_SEND",
      "Nothing is left to send. Someone may have recorded it already.",
    );
  }
  if (!known && amountPaise > before.unsentPaise) {
    throw new OpsRefusal(
      "EXCEEDS_DUE",
      `Only ${formatCurrencyAmount(before.unsentPaise, SETTLEMENT_CURRENCY)} of the fees given back is not recorded as sent yet. Refresh the list before you record this.`,
    );
  }
  let journalId: string | null;
  try {
    journalId = await raiseFeeDebt(tx, {
      payee,
      key,
      amountPaise,
      other: { kind: "CASH" },
      description: `Returned bank fee sent by bank transfer ${reference} on ${sent.sentOn}`,
      paymentId: null,
      replayConflictExpected: true,
    });
  } catch (err) {
    if (err instanceof LedgerReplayConflictError) {
      throw new OpsRefusal(
        "REFERENCE_REUSED",
        "This bank reference is already recorded for a different amount.",
      );
    }
    throw err;
  }
  if (!journalId) {
    return {
      status: "replayed",
      dueBeforePaise: before.duePaise,
      dueAfterPaise: before.duePaise,
    };
  }
  await stageClawbackNotice(tx, {
    payee,
    journalId,
    event: "SENT",
    amountPaise,
    message: disputeFeeSentMessage(amountPaise, payee.rail === "ORG"),
  });
  return {
    status: "recorded",
    dueBeforePaise: before.duePaise,
    dueAfterPaise: (await readFeeCredit(tx, payee)).duePaise,
  };
}
