import {
  noteReportedFault,
  reportSentryError,
  reportSentryMessage,
} from "@/lib/observability/report";
import type { PrismaLike } from "@/lib/prisma";
import { isWriteConflict } from "@/lib/db/pg-errors";
/**
 * #771 D1/D5 — double-entry posting helper (Batch 2 foundation).
 *
 * Every cash event posts ONE balanced LedgerTransaction: Σ(DEBIT) == Σ(CREDIT),
 * all amounts positive paise. Balances are DERIVED via `ledgerBalancePaise()` —
 * never stored, so postings to shared accounts (CASH, GST_PAYABLE) write no
 * common row and never serialize each other. `BillingAccount.walletBalancePaise` survives only as a cache for the
 * atomic-debit guard, asserted against balance(WALLET) by the reconcile cron.
 *
 * Accounts resolve on demand to a DETERMINISTIC id
 * (`<kind>|<orgId|_>|<membershipId|_>|<currency>`) so concurrent posts to the
 * same scope dedupe on the primary key — sidestepping the Postgres
 * nullable-unique gotcha (a unique index does not dedupe NULLs).
 *
 * Idempotency: `LedgerTransaction.idempotencyKey` is `@unique`; a replay with the
 * same economic content is a no-op and any other replay throws
 * `LedgerReplayConflictError`. Safe to call inside an existing `$transaction` (pass the
 * tx client). Chart of accounts + per-flow postings: see
 * `docs/finance/20-ledger/02-chart-of-accounts.md` + `docs/finance/20-ledger/04-postings.md`.
 */
import type {
  Currency,
  LedgerAccountKind,
  LedgerDirection,
  LedgerTransactionKind,
} from "@prisma/client";
import { sumPaise } from "@/lib/payments/utils/money";

export interface AccountRef {
  kind: LedgerAccountKind;
  /** Org-scoped accounts (WALLET, ORG_PAYABLE, ORG_RECEIVABLE). */
  organizationId?: string | null;
  /** Consultant-scoped accounts (EXPERT_PAYABLE, EXPERT_RECEIVABLE). */
  expertProfileId?: string | null;
  /**
   * Leave unset (INR): the ledger is INR paise, and the sidecar CHECK
   * `ledger_account_currency_inr` rejects any other account currency.
   */
  currency?: Currency;
}

export interface Posting {
  account: AccountRef;
  direction: LedgerDirection;
  amountPaise: number;
}

export interface PostLedgerTxnInput {
  idempotencyKey: string;
  // #778 §B — typed txn kind (LedgerTransactionKind enum). Overage rides
  // existing kinds — CHARGE_ORG via INVOICE_*, CHARGE_MEMBER via its own
  // BOOKING-shaped side-charge posting (#775) — so there is no distinct OVERAGE.
  kind: LedgerTransactionKind;
  description?: string;
  paymentId?: string | null;
  invoiceId?: string | null;
  payoutId?: string | null;
  postings: Posting[];
}

export class LedgerImbalanceError extends Error {
  constructor(
    public idempotencyKey: string,
    public debitPaise: number,
    public creditPaise: number,
  ) {
    super(
      `Ledger transaction "${idempotencyKey}" unbalanced: debit=${debitPaise} credit=${creditPaise}`,
    );
    this.name = "LedgerImbalanceError";
  }
}

/** The kinds whose account ids were minted under their pre-rename spelling; rows keep it. */
const STORED_KIND_IN_ID: Partial<Record<LedgerAccountKind, string>> = {
  EXPERT_PAYABLE: "CONSULTANT_PAYABLE",
  EXPERT_RECEIVABLE: "CONSULTANT_RECEIVABLE",
};

/** Deterministic account id for a scope; stable across calls, so inserts dedupe on the key. */
export function ledgerAccountId(ref: AccountRef): string {
  const currency = ref.currency ?? "INR";
  const kind = STORED_KIND_IN_ID[ref.kind] ?? ref.kind;
  return `${kind}|${ref.organizationId ?? "_"}|${ref.expertProfileId ?? "_"}|${currency}`;
}

/**
 * Ensures every distinct account of one transaction exists in a single insert,
 * in id order so concurrent posters lock new rows in the same order. The
 * entries' foreign key is what proves each account exists.
 */
async function ensureAccounts(
  db: PrismaLike,
  refs: readonly AccountRef[],
): Promise<string[]> {
  const byId = new Map(refs.map((ref) => [ledgerAccountId(ref), ref]));
  await db.ledgerAccount.createMany({
    data: [...byId]
      .sort(([a], [b]) => Number(a > b) - Number(a < b))
      .map(([id, ref]) => ({
        id,
        kind: ref.kind,
        organizationId: ref.organizationId ?? null,
        expertProfileId: ref.expertProfileId ?? null,
        currency: ref.currency ?? "INR",
      })),
    skipDuplicates: true,
  });
  return refs.map(ledgerAccountId);
}

/** One account's total on one side of a journal, in paise. */
export interface LedgerLineTotal {
  accountId: string;
  direction: LedgerDirection;
  amountPaise: number;
}

/** What a replay must match: kind, linked references and per-account totals; never free text. */
export interface LedgerEconomicContent {
  kind: LedgerTransactionKind;
  paymentId: string | null;
  invoiceId: string | null;
  payoutId: string | null;
  lines: LedgerLineTotal[];
}

/**
 * A posted key was replayed with different economic content. The posted journal
 * stands; the caller's transaction must roll back so nothing is marked done.
 */
export class LedgerReplayConflictError extends Error {
  readonly code = "LEDGER_REPLAY_CONFLICT";
  constructor(
    public readonly idempotencyKey: string,
    public readonly stored: LedgerEconomicContent,
    public readonly requested: LedgerEconomicContent,
  ) {
    super(
      `Ledger replay on "${idempotencyKey}" differs from the posted journal; nothing was posted`,
    );
    this.name = "LedgerReplayConflictError";
  }
}

/** Totals grouped by (account, direction), sorted, so posting order and line splits never matter. */
function lineTotals(
  lines: readonly {
    accountId: string;
    direction: LedgerDirection;
    amountPaise: number | bigint;
  }[],
): LedgerLineTotal[] {
  const totals = new Map<string, LedgerLineTotal>();
  for (const line of lines) {
    const key = `${line.accountId}\n${line.direction}`;
    const total = totals.get(key);
    const paise = sumPaise(line.amountPaise);
    if (total) total.amountPaise += paise;
    else {
      totals.set(key, {
        accountId: line.accountId,
        direction: line.direction,
        amountPaise: paise,
      });
    }
  }
  return [...totals.entries()]
    .sort(([a], [b]) => Number(a > b) - Number(a < b))
    .map(([, total]) => total);
}

function contentKey(content: LedgerEconomicContent): string {
  return JSON.stringify([
    content.kind,
    content.paymentId,
    content.invoiceId,
    content.payoutId,
    content.lines.map((l) => [l.accountId, l.direction, l.amountPaise]),
  ]);
}

const POSTED_CONTENT_SELECT = {
  id: true,
  kind: true,
  paymentId: true,
  invoiceId: true,
  payoutId: true,
  entries: {
    select: { accountId: true, direction: true, amountPaise: true },
  },
} as const;

type PostedJournal = {
  id: string;
  kind: LedgerTransactionKind;
  paymentId: string | null;
  invoiceId: string | null;
  payoutId: string | null;
  entries: {
    accountId: string;
    direction: LedgerDirection;
    amountPaise: number | bigint;
  }[];
};

export interface PostLedgerTxnOptions {
  /** The caller treats a differing replay of its key as a normal outcome: still thrown, reported at info. */
  replayConflictExpected?: boolean;
}

/** Event id of each key's reported conflict in this process ("" when reported as expected); bounded. */
const reportedReplayConflicts = new Map<string, string>();
const MAX_REPORTED_REPLAY_CONFLICTS = 500;

/** One event per key per process; a later conflict on the key is the same fault to a caller's re-report. */
function reportReplayConflict(
  conflict: LedgerReplayConflictError,
  expected: boolean,
): void {
  const prior = reportedReplayConflicts.get(conflict.idempotencyKey);
  if (prior !== undefined) {
    if (prior) noteReportedFault(conflict, prior);
    return;
  }
  if (reportedReplayConflicts.size >= MAX_REPORTED_REPLAY_CONFLICTS) {
    reportedReplayConflicts.clear();
  }
  const eventId = reportSentryError(conflict, {
    subsystem: "payments",
    op: "ledger.replay-conflict",
    level: expected ? "info" : "error",
    expected,
    extra: {
      idempotencyKey: conflict.idempotencyKey,
      stored: conflict.stored,
      requested: conflict.requested,
    },
  });
  reportedReplayConflicts.set(conflict.idempotencyKey, expected ? "" : eventId);
}

/** An identical replay returns the posted journal; any other replay throws. */
function replayOf(
  posted: PostedJournal,
  input: PostLedgerTxnInput,
  requested: LedgerEconomicContent,
  options: PostLedgerTxnOptions,
): { transactionId: string; created: false } {
  const stored: LedgerEconomicContent = {
    kind: posted.kind,
    paymentId: posted.paymentId,
    invoiceId: posted.invoiceId,
    payoutId: posted.payoutId,
    lines: lineTotals(posted.entries),
  };
  if (contentKey(stored) !== contentKey(requested)) {
    const conflict = new LedgerReplayConflictError(
      input.idempotencyKey,
      stored,
      requested,
    );
    reportReplayConflict(conflict, options.replayConflictExpected ?? false);
    throw conflict;
  }
  return { transactionId: posted.id, created: false };
}

/**
 * Post a balanced double-entry transaction. Throws `LedgerImbalanceError` if
 * Σ(DEBIT) !== Σ(CREDIT). A replay of a posted key returns `created: false` when
 * its economic content matches, and throws `LedgerReplayConflictError` otherwise.
 */
export async function postLedgerTxn(
  db: PrismaLike,
  input: PostLedgerTxnInput,
  options: PostLedgerTxnOptions = {},
): Promise<{ transactionId: string; created: boolean }> {
  if (input.postings.length === 0) {
    const err = new Error(
      `postLedgerTxn "${input.idempotencyKey}": no postings`,
    );
    reportSentryError(err, { subsystem: "payments" });
    throw err;
  }
  let debit = 0;
  let credit = 0;
  for (const p of input.postings) {
    if (!Number.isInteger(p.amountPaise) || p.amountPaise <= 0) {
      const err = new Error(
        `postLedgerTxn "${input.idempotencyKey}": each posting must be a positive integer paise (got ${p.amountPaise})`,
      );
      reportSentryError(err, { subsystem: "payments" });
      throw err;
    }
    if (p.direction === "DEBIT") debit += p.amountPaise;
    else credit += p.amountPaise;
  }
  if (debit !== credit) {
    const err = new LedgerImbalanceError(input.idempotencyKey, debit, credit);
    reportSentryError(err, { subsystem: "payments" });
    throw err;
  }

  const requested: LedgerEconomicContent = {
    kind: input.kind,
    paymentId: input.paymentId ?? null,
    invoiceId: input.invoiceId ?? null,
    payoutId: input.payoutId ?? null,
    lines: lineTotals(
      input.postings.map((p) => ({
        accountId: ledgerAccountId(p.account),
        direction: p.direction,
        amountPaise: p.amountPaise,
      })),
    ),
  };

  // Fast path only: the unique index on the key is the guard, and a racing
  // insert surfaces as P2002 below.
  const existing = await db.ledgerTransaction.findUnique({
    where: { idempotencyKey: input.idempotencyKey },
    select: POSTED_CONTENT_SELECT,
  });
  if (existing) {
    const replay = replayOf(existing, input, requested, options);
    reportSentryMessage("Ledger posting idempotency short-circuit", {
      subsystem: "payments",
      expected: true,
      extra: { idempotencyKey: input.idempotencyKey, kind: input.kind },
    });
    return replay;
  }

  const accountIds = await ensureAccounts(
    db,
    input.postings.map((p) => p.account),
  );

  let txn: { id: string };
  try {
    txn = await db.ledgerTransaction.create({
      data: {
        idempotencyKey: input.idempotencyKey,
        kind: input.kind,
        description: input.description,
        paymentId: input.paymentId ?? null,
        invoiceId: input.invoiceId ?? null,
        payoutId: input.payoutId ?? null,
        entries: {
          create: input.postings.map((p, i) => ({
            accountId: accountIds[i],
            direction: p.direction,
            amountPaise: BigInt(p.amountPaise),
          })),
        },
      },
      select: { id: true },
    });
  } catch (err) {
    // A concurrent poster committed the key first. On the base client the
    // failed insert is isolated, so the winner is re-read and compared like any
    // replay; inside a transaction Postgres has aborted it (25P02), so the re-read
    // fails and the original P2002 is rethrown for the caller to roll back.
    if (
      typeof err === "object" &&
      err !== null &&
      (err as { code?: string }).code === "P2002"
    ) {
      let winner: PostedJournal | null = null;
      try {
        winner = await db.ledgerTransaction.findUnique({
          where: { idempotencyKey: input.idempotencyKey },
          select: POSTED_CONTENT_SELECT,
        });
      } catch (rescueErr) {
        reportSentryError(rescueErr, {
          subsystem: "payments",
          expected: true,
          extra: { idempotencyKey: input.idempotencyKey },
        });
      }
      if (winner) {
        const replay = replayOf(winner, input, requested, options);
        reportSentryMessage("Ledger posting P2002 race rescued", {
          subsystem: "payments",
          expected: true,
          extra: { idempotencyKey: input.idempotencyKey, kind: input.kind },
        });
        return replay;
      }
    }
    // An unrecovered ledger-write failure is reported here so every caller is
    // covered. A write conflict is retried by the caller, so it is not a fault.
    reportSentryError(err, {
      subsystem: "payments",
      expected: isWriteConflict(err),
      extra: { idempotencyKey: input.idempotencyKey, kind: input.kind },
    });
    throw err;
  }

  return { transactionId: txn.id, created: true };
}

/**
 * Signed balance (Σ DEBIT − Σ CREDIT) of an account, in paise, aggregated from
 * the journal. For liability accounts (WALLET, *_PAYABLE) the amount owed is the
 * negative of this (credit normal); callers interpret per kind.
 */
export async function ledgerBalancePaise(
  db: PrismaLike,
  ref: AccountRef,
): Promise<number> {
  const rows = await db.ledgerEntry.groupBy({
    by: ["direction"],
    where: { accountId: ledgerAccountId(ref) },
    _sum: { amountPaise: true },
  });
  // #780 — groupBy _sum bypasses the result extension; still bigint at runtime.
  let debit = 0;
  let credit = 0;
  for (const r of rows) {
    if (r.direction === "DEBIT") debit = sumPaise(r._sum.amountPaise);
    else credit = sumPaise(r._sum.amountPaise);
  }
  return debit - credit;
}
