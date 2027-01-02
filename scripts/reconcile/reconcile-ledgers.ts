/** Paged audit of journal-derived caches; Postgres-enforced invariants are not re-scanned. */

import prisma, { type Tx } from "@/lib/prisma";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { orgFundedLegsWhere } from "@/lib/payments/org-funded";
import { sumPaise } from "@/lib/payments/utils/money";
import { withCronLock, LONG_JOB_TTL_MS } from "@/lib/cron/with-cron-lock";
import { ledgerAccountId } from "@/lib/payments/ledger/post";
import { GIVEN_BACK_KEY_PREFIX } from "@/lib/payments/billing/overage-base-carve";
import { WAIVED_REASONS } from "@/lib/payments/billing/overage-transitions";
import { readBorneAgain } from "@/lib/payments/payouts/kept-pay";
import { readTaxGivenBackWithShares } from "@/lib/payments/tax/tds-service";
import {
  latestDriftFreezeIds,
  releaseReconciledWalletFreezes,
  type WalletAccountRef,
} from "@/lib/payments/wallet-freeze";
import {
  orgInvoiceGstFindings,
  walletOverageGstFindings,
  staleClawbackFindings,
} from "./tax-and-clawback-steps";
import {
  evaluateLedgerBaseline,
  LEDGER_FINDINGS_BASELINE,
} from "./ledger-findings-baseline";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";

export type ReconcileScope = {
  /** Human-readable scope tag, e.g. "full" or "org:<orgId>". */
  scope: string;
  /** When present, limit the audit to a single organization. */
  organizationId?: string;
  /** Authenticated user id that initiated this run (null for scheduled cron). */
  triggeredById?: string;
  /** Awaited as soon as the wallet step finds drift, so a run cut off later in the audit has already acted on it. */
  onWalletDrift?: (reportId: string, findings: Finding[]) => Promise<void>;
};

/**
 * Every kind of finding the auditor can raise. The list is the single source
 * of truth: `Finding["kind"]` is derived from it, and the checked-in baseline
 * is validated against it, so a retired kind can never sit in the baseline.
 */
export const RECONCILE_FINDING_KINDS = [
  "WALLET_BALANCE_DRIFT",
  "EARNINGS_LEDGER_DRIFT",
  "PROGRAM_ASSIGNMENT_ENGAGEMENTS_DRIFT",
  "ACTIVE_SEAT_COUNT_DRIFT",
  "ORG_PAYOUT_TOTAL_MISMATCH",
  "CREDIT_POOL_CONSUMED_DRIFT",
  "OVERAGE_COUNT_DRIFT",
  "OVERAGE_CHARGESTATUS_INTEGRITY",
  // A booking its member pays whole was cancelled and nothing of their charge went back.
  "MEMBER_CHARGE_AFTER_CANCEL",
  // A booking gave a programme period back more than that period had counted for it.
  "PROGRAM_PERIOD_RETURNED_TOO_MUCH",
  "REFUND_BOOKING_COHERENCE",
  "REVERSED_EARNING_WITHOUT_REFUND_TXN",
  "COMPLETED_PAYOUT_WITHOUT_LEDGER_TXN",
  "LEDGER_DUAL_WRITE_GAP",
  "EARNINGS_WITHOUT_BOOKING_TXN",
  "SPLIT_SUM_MISMATCH",
  "OVERAGE_SETTLEMENT_MISMATCH",
  // An anti-invoice-fraud park older than 24h. Detect-only: age never
  // releases a park.
  "PENDING_TRUST_PARK_STALE",
  // The referral-credit liability disagrees with the vested, unredeemed credit balance.
  "REFERRAL_CREDIT_LIABILITY_DRIFT",
  // A settled refund of a parked capture left UNAPPLIED_RECEIPTS non-zero.
  "UNAPPLIED_RECEIPTS_RESIDUE",
  // An org invoice's output tax differs from the GST_PAYABLE its bookings posted.
  "ORG_INVOICE_GST_MISMATCH",
  // One per run: clawbacks still unrecovered after the 90-day window.
  "CLAWBACK_RECEIVABLE_STALE",
] as const;

export type ReconcileFindingKind = (typeof RECONCILE_FINDING_KINDS)[number];

export type Finding = z.infer<typeof findingSchema>;

export type ReconcileRunStatus = "RUNNING" | "COMPLETED" | "FAILED";

export type ReconcileCounts = {
  orgsChecked: number;
  accountsChecked: number;
  assignmentsChecked: number;
  subscriptionsChecked: number;
  paymentsChecked: number;
  payoutsChecked: number;
  earningsPaymentsWithoutBookingTxn: number;
};

export type ReconcileReport = {
  id: string;
  runAt: Date;
  scope: string;
  isBalanced: boolean;
  durationMs: number;
  summary: ReconcileCounts & {
    /** Every finding the run raised, baselined or not. */
    discrepanciesCount: number;
    /** How many findings the checked-in baseline excuses. */
    baselinedCount: number;
    /** How many findings the baseline does not excuse — each one fails the run. */
    unbaselinedCount: number;
    /** Baseline entries whose expiry has passed. They excuse nothing. */
    baselineExpiredCount: number;
    /** Why the baseline was rejected. A non-empty list fails the run. */
    baselineProblems: string[];
    status?: ReconcileRunStatus;
    calls?: number;
    nextStep?: number;
    cursor?: string;
    interruptions?: number;
  };
  findings: Finding[];
  /** Set when a scheduled run returned today's completed verdict instead of auditing again. */
  reused?: boolean;
};

const CHUNK = 5_000;

/**
 * #1408 — the clawback dual-write gap, compared on AMOUNTS rather than on the
 * presence of a posting. Pure helper so unit tests can drive it directly.
 */
export function clawbackDualWriteGapFindings(
  payouts: {
    id: string;
    organizationId: string;
    clawbackAmountPaise: number | bigint;
  }[],
  postedPaiseByPayout: Map<string, number>,
): Finding[] {
  const out: Finding[] = [];
  for (const po of payouts) {
    const expected = Number(po.clawbackAmountPaise);
    if (!Number.isSafeInteger(expected)) {
      throw new Error(
        `clawbackDualWriteGapFindings: OrganizationPayout ${po.id} has clawbackAmountPaise=${po.clawbackAmountPaise}, outside the safe-integer range — the shortfall comparison would round and could suppress a LEDGER_DUAL_WRITE_GAP.`,
      );
    }
    const actual = postedPaiseByPayout.get(po.id) ?? 0;
    if (actual >= expected) continue;
    out.push({
      kind: "LEDGER_DUAL_WRITE_GAP",
      organizationId: po.organizationId,
      payoutId: po.id,
      expectedPaise: expected,
      actualPaise: actual,
      deltaPaise: expected - actual,
      details: {
        scope: "org-payout-clawback",
        note:
          actual === 0
            ? "OrganizationPayout.clawbackAmountPaise > 0 but no clawback:* ledger transaction against this payout."
            : "OrganizationPayout.clawbackAmountPaise exceeds the summed ORG_PAYABLE CREDIT of its clawback:* postings — a later clawback's dual write was lost.",
      },
    });
  }
  return out;
}

type StepCtx = {
  opts: ReconcileScope;
  now: Date;
  findings: Finding[];
  counts: ReconcileCounts;
  db: SnapshotTx;
  cursor?: string;
  nextCursor?: string;
  /** Wallet-step accounts whose cache equals their journal in this page's snapshot. */
  inSyncWallets?: WalletAccountRef[];
};

const RECONCILE_PAGE_SIZE = 100;
const SLICE_START_BUDGET_MS = 6_000;
const COMPARISON_TIMEOUT_MS = 8_000;

function pageWhere(ctx: StepCtx) {
  return ctx.cursor ? { id: { gt: ctx.cursor } } : {};
}

function pageOptions() {
  return { take: RECONCILE_PAGE_SIZE, orderBy: { id: "asc" as const } };
}

function recordPage(ctx: StepCtx, rows: readonly { id: string }[]) {
  if (rows.length === RECONCILE_PAGE_SIZE) ctx.nextCursor = rows.at(-1)?.id;
}

// --- (A): per BillingAccount wallet balance vs derived WALLET account (set-based) ---
/** Each wallet page compares its complete journal history inside one bounded snapshot. */
const WALLET_SNAPSHOT_TIMEOUT_MS = 8_000;

type SnapshotTx = Tx;

/** Each org's journal-owed WALLET total, keyed `<orgId>:<currency>`; read on the snapshot's `tx`. */
async function walletTotalsByOrgCurrency(
  tx: SnapshotTx,
  organizationIds: string[],
): Promise<Map<string, number>> {
  const walletLedgerAccounts = await tx.ledgerAccount.findMany({
    where: {
      kind: "WALLET",
      organizationId: { in: organizationIds },
    },
    select: { id: true, organizationId: true },
  });
  const walletAccountIds = walletLedgerAccounts.map((a) => a.id);
  const netByAccountId = new Map<string, number>();
  // Sequential on purpose: an interactive transaction runs one statement at a time.
  for (let i = 0; i < walletAccountIds.length; i += CHUNK) {
    const sums = await tx.ledgerEntry.groupBy({
      by: ["accountId", "direction"],
      where: { accountId: { in: walletAccountIds.slice(i, i + CHUNK) } },
      _sum: { amountPaise: true },
    });
    for (const row of sums) {
      const amt = sumPaise(row._sum.amountPaise);
      // WALLET is a credit-normal liability: amount owed = Σ CREDIT − Σ DEBIT
      const signed = row.direction === "CREDIT" ? amt : -amt;
      netByAccountId.set(
        row.accountId,
        (netByAccountId.get(row.accountId) ?? 0) + signed,
      );
    }
  }
  const totals = new Map<string, number>();
  for (const wa of walletLedgerAccounts) {
    if (!wa.organizationId) continue;
    const key = `${wa.organizationId}:${SETTLEMENT_CURRENCY}`;
    totals.set(key, (totals.get(key) ?? 0) + (netByAccountId.get(wa.id) ?? 0));
  }
  return totals;
}

/**
 * Cached wallet balances against their WALLET journal sums, read in ONE
 * read-only REPEATABLE READ snapshot so a booking committing mid-read is not
 * drift. Scoped to an org, to one billing account, or to every account.
 */
export function walletDriftFindings(scope: {
  organizationId?: string;
  billingAccountId?: string;
  afterId?: string;
  take?: number;
}): Promise<{
  findings: Finding[];
  accountsChecked: number;
  inSync: WalletAccountRef[];
  nextCursor?: string;
}> {
  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      await tx.$executeRaw`SET LOCAL statement_timeout = '6s'`;
      let accountFilter: Prisma.BillingAccountWhereInput = {};
      if (scope.billingAccountId)
        accountFilter = { id: scope.billingAccountId };
      else if (scope.afterId) accountFilter = { id: { gt: scope.afterId } };
      const accounts = await tx.billingAccount.findMany({
        orderBy: { id: "asc" },
        ...(scope.take ? { take: scope.take } : {}),
        where: {
          ...(scope.organizationId ? { ownerOrgId: scope.organizationId } : {}),
          ...accountFilter,
        },
        select: {
          id: true,
          walletBalancePaise: true,
          ownerOrgId: true,
        },
      });
      if (accounts.length === 0) {
        return { findings: [], accountsChecked: 0, inSync: [] };
      }

      const totals = await walletTotalsByOrgCurrency(tx, [
        ...new Set(accounts.map((account) => account.ownerOrgId)),
      ]);
      const findings: Finding[] = [];
      const inSync: WalletAccountRef[] = [];
      for (const acct of accounts) {
        const walletTotal =
          totals.get(`${acct.ownerOrgId}:${SETTLEMENT_CURRENCY}`) ?? 0;
        const bal = acct.walletBalancePaise ?? 0;
        if (walletTotal === bal) {
          inSync.push({
            billingAccountId: acct.id,
            organizationId: acct.ownerOrgId,
            driftFreezeId: null,
          });
        } else {
          findings.push({
            kind: "WALLET_BALANCE_DRIFT",
            billingAccountId: acct.id,
            organizationId: acct.ownerOrgId,
            expectedPaise: walletTotal,
            actualPaise: bal,
            deltaPaise: bal - walletTotal,
          });
        }
      }
      // Read in this snapshot, so a freeze written after it is never released.
      const driftFreezes = await latestDriftFreezeIds(
        tx,
        inSync.map((a) => a.billingAccountId),
      );
      for (const a of inSync) {
        a.driftFreezeId = driftFreezes.get(a.billingAccountId) ?? null;
      }
      return {
        findings,
        accountsChecked: accounts.length,
        inSync,
        ...(scope.take && accounts.length === scope.take
          ? { nextCursor: accounts.at(-1)?.id }
          : {}),
      };
    },
    {
      isolationLevel: "RepeatableRead",
      maxWait: 1_000,
      timeout: WALLET_SNAPSHOT_TIMEOUT_MS,
    },
  );
}

async function stepWalletBalance(ctx: StepCtx): Promise<void> {
  const { findings, accountsChecked, inSync, nextCursor } =
    await walletDriftFindings({
      organizationId: ctx.opts.organizationId,
      afterId: ctx.cursor,
      take: RECONCILE_PAGE_SIZE,
    });
  ctx.nextCursor = nextCursor;
  ctx.inSyncWallets = inSync;
  ctx.counts.accountsChecked += accountsChecked;
  ctx.findings.push(...findings);
}

/**
 * The charges whose session still counts as past the limit: all that stand, and one its member was refunded by hand or
 * let off, for the session was not given back.
 */
const COUNTED_OVERAGE = {
  OR: [
    { chargeStatus: { not: "REVERSED" } },
    {
      chargeStatus: "REVERSED",
      overageBehavior: "CHARGE_MEMBER",
      chargeFailureReason: null,
      payment: { paymentStatus: "SUCCEEDED" },
      bookingUtilization: { reversedAt: null },
    },
    {
      chargeStatus: "REVERSED",
      chargeFailureReason: { in: WAIVED_REASONS },
      bookingUtilization: { reversedAt: null },
    },
  ],
} satisfies Prisma.OverageEventWhereInput;

// --- (E): per ProgramAssignment engagement / credit-pool / overage meters (set-based) ---
async function stepAssignmentMeters(ctx: StepCtx): Promise<void> {
  const liveAssignments = await ctx.db.programAssignment.findMany({
    ...pageOptions(),
    where: {
      ...pageWhere(ctx),
      periodEnd: { gte: ctx.now },
      ...(ctx.opts.organizationId
        ? {
            program: {
              contract: { organizationId: ctx.opts.organizationId },
            },
          }
        : {}),
    },
    select: {
      id: true,
      engagementsUsed: true,
      consumedPaise: true,
      overageCount: true,
      program: {
        select: {
          type: true,
          contract: { select: { organizationId: true } },
        },
      },
    },
  });
  recordPage(ctx, liveAssignments);
  ctx.counts.assignmentsChecked += liveAssignments.length;
  if (liveAssignments.length === 0) return;

  const assignmentIds = liveAssignments.map((a) => a.id);
  const usageByAssignment = new Map<
    string,
    { engagements: number; pricePaise: number }
  >();
  const overageByAssignment = new Map<string, number>();

  for (let i = 0; i < assignmentIds.length; i += CHUNK) {
    const slice = assignmentIds.slice(i, i + CHUNK);
    const [usageRows, overageRows] = await Promise.all([
      ctx.db.usageLedgerEntry.groupBy({
        by: ["programAssignmentId"],
        where: { programAssignmentId: { in: slice } },
        _sum: { engagementsConsumed: true, priceAtBookingPaise: true },
      }),
      ctx.db.overageEvent.groupBy({
        by: ["programAssignmentId"],
        where: { programAssignmentId: { in: slice }, ...COUNTED_OVERAGE },
        _count: { _all: true },
      }),
    ]);
    for (const u of usageRows) {
      if (!u.programAssignmentId) continue;
      usageByAssignment.set(u.programAssignmentId, {
        engagements: u._sum?.engagementsConsumed ?? 0,
        pricePaise: sumPaise(u._sum?.priceAtBookingPaise),
      });
    }
    for (const o of overageRows) {
      overageByAssignment.set(o.programAssignmentId, o._count._all);
    }
  }

  for (const a of liveAssignments) {
    const usage = usageByAssignment.get(a.id);
    const ledgerTotal = usage?.engagements ?? 0;
    if (ledgerTotal !== a.engagementsUsed) {
      ctx.findings.push({
        kind: "PROGRAM_ASSIGNMENT_ENGAGEMENTS_DRIFT",
        programAssignmentId: a.id,
        organizationId: a.program.contract.organizationId,
        expectedPaise: ledgerTotal,
        actualPaise: a.engagementsUsed,
        deltaPaise: a.engagementsUsed - ledgerTotal,
        details: {
          unit: "engagements",
          note: "ProgramAssignment.engagementsUsed disagrees with sum(UsageLedgerEntry.engagementsConsumed). Investigate via the assignment's UsageLedgerEntry trail and the recordBookingUtilization() write path.",
        },
      });
    }

    if (a.program.type === "CREDIT_POOL") {
      const priceTotal = usage?.pricePaise ?? 0;
      if (priceTotal !== a.consumedPaise) {
        ctx.findings.push({
          kind: "CREDIT_POOL_CONSUMED_DRIFT",
          programAssignmentId: a.id,
          organizationId: a.program.contract.organizationId,
          expectedPaise: priceTotal,
          actualPaise: a.consumedPaise,
          deltaPaise: a.consumedPaise - priceTotal,
          details: {
            unit: "paise",
            note: "ProgramAssignment.consumedPaise disagrees with sum(UsageLedgerEntry.priceAtBookingPaise). Investigate the CREDIT_POOL money-meter write in recordBookingUtilization()/reverseBookingUtilization().",
          },
        });
      }
    }

    const liveOverage = overageByAssignment.get(a.id) ?? 0;
    if (liveOverage !== a.overageCount) {
      ctx.findings.push({
        kind: "OVERAGE_COUNT_DRIFT",
        programAssignmentId: a.id,
        organizationId: a.program.contract.organizationId,
        expectedPaise: liveOverage,
        actualPaise: a.overageCount,
        deltaPaise: a.overageCount - liveOverage,
        details: {
          unit: "events",
          note: "ProgramAssignment.overageCount disagrees with count(OverageEvent where chargeStatus not in REVERSED). Check the bump in recordBookingUtilization() vs the full-reversal decrement in reverseBookingUtilization(); a charged-then-refunded overage is the expected #716 cause.",
        },
      });
    }
  }
}

/** Each booking's uses by period, ended ones too: a counter can agree with rows that took a use off the wrong period. */
async function stepPeriodReturns(ctx: StepCtx): Promise<void> {
  const periods = await ctx.db.programAssignment.findMany({
    ...pageOptions(),
    where: {
      ...pageWhere(ctx),
      ...(ctx.opts.organizationId && {
        program: { contract: { organizationId: ctx.opts.organizationId } },
      }),
    },
    select: {
      id: true,
      program: { select: { contract: { select: { organizationId: true } } } },
    },
  });
  recordPage(ctx, periods);
  if (periods.length === 0) return;
  const below = await ctx.db.usageLedgerEntry.groupBy({
    by: ["programAssignmentId", "paymentId"],
    where: {
      programAssignmentId: { in: periods.map((p) => p.id) },
      paymentId: { not: null },
    },
    _sum: { engagementsConsumed: true, priceAtBookingPaise: true },
    having: {
      OR: [
        { engagementsConsumed: { _sum: { lt: 0 } } },
        { priceAtBookingPaise: { _sum: { lt: 0 } } },
      ],
    },
  });
  for (const row of below) {
    const uses = row._sum?.engagementsConsumed ?? 0;
    ctx.findings.push({
      kind: "PROGRAM_PERIOD_RETURNED_TOO_MUCH",
      programAssignmentId: row.programAssignmentId ?? undefined,
      organizationId: periods.find((p) => p.id === row.programAssignmentId)
        ?.program.contract.organizationId,
      paymentId: row.paymentId ?? undefined,
      expectedPaise: 0,
      actualPaise: uses,
      deltaPaise: uses,
      details: {
        unit: "engagements",
        pricePaise: sumPaise(row._sum?.priceAtBookingPaise),
        note: "A payment's UsageLedgerEntry rows for this period come to less than zero, so a use counted in another period was given back to this one. Compare its rows by programAssignmentId; reverseBookingUtilization() gives each use back to the period that counted it.",
      },
    });
  }
}

// --- (G2) #782: OverageEvent link/state integrity ---
async function stepOverageIntegrity(ctx: StepCtx): Promise<void> {
  const badOverage = await ctx.db.overageEvent.findMany({
    ...pageOptions(),
    where: {
      ...pageWhere(ctx),
      ...(ctx.opts.organizationId
        ? {
            programAssignment: {
              program: {
                contract: { organizationId: ctx.opts.organizationId },
              },
            },
          }
        : {}),
      OR: [
        {
          overageBehavior: "CHARGE_MEMBER",
          chargeStatus: { in: ["PENDING", "FAILED", "CHARGED"] },
          paymentId: null,
        },
        {
          overageBehavior: "CHARGE_ORG",
          chargeStatus: "ACCRUED",
          invoiceLineItemId: null,
        },
        {
          overageBehavior: "CHARGE_ORG",
          chargeStatus: "CHARGED",
          invoiceLineItemId: null,
          OR: [
            { paymentId: null },
            { payment: { legs: { none: { source: "WALLET" } } } },
          ],
        },
        { chargeStatus: "CHARGED", settledAt: null },
      ],
    },
    select: {
      id: true,
      overageBehavior: true,
      chargeStatus: true,
      paymentId: true,
      invoiceLineItemId: true,
      settledAt: true,
      marginalPaise: true,
      programAssignment: {
        select: {
          id: true,
          program: {
            select: { contract: { select: { organizationId: true } } },
          },
        },
      },
    },
  });
  recordPage(ctx, badOverage);
  for (const ev of badOverage) {
    ctx.findings.push({
      kind: "OVERAGE_CHARGESTATUS_INTEGRITY",
      programAssignmentId: ev.programAssignment.id,
      organizationId: ev.programAssignment.program.contract.organizationId,
      expectedPaise: ev.marginalPaise,
      actualPaise: ev.marginalPaise,
      deltaPaise: 0,
      details: {
        unit: "event",
        overageEventId: ev.id,
        overageBehavior: ev.overageBehavior,
        chargeStatus: ev.chargeStatus,
        paymentId: ev.paymentId,
        invoiceLineItemId: ev.invoiceLineItemId,
        settledAt: ev.settledAt?.toISOString() ?? null,
        note: "OverageEvent link/state invariant violated: CHARGE_MEMBER pending/failed/charged without a side-Payment, CHARGE_ORG accrued without an InvoiceLineItem, CHARGE_ORG charged with neither an InvoiceLineItem nor a booking Payment carrying the WALLET leg that collected it, or CHARGED without settledAt. Trace the transitionOverage() path that produced this state.",
      },
    });
  }
}

/** A cancelled booking whose own payment is ₹0 because its member pays it whole, with no refund made or owed for it. */
async function stepMemberChargeAfterCancel(ctx: StepCtx): Promise<void> {
  const charges = await ctx.db.overageEvent.findMany({
    ...pageOptions(),
    relationLoadStrategy: "join",
    where: {
      ...pageWhere(ctx),
      ...(ctx.opts.organizationId && {
        programAssignment: {
          program: { contract: { organizationId: ctx.opts.organizationId } },
        },
      }),
      overageBehavior: "CHARGE_MEMBER",
      chargeStatus: { in: ["PENDING", "CHARGED"] },
      basePaise: { gt: 0 },
      bookingUtilization: {
        payment: {
          amountPaise: 0,
          refundOwedKey: null,
          refunds: { none: {} },
          appointment: {
            occurrences: { none: { completionStatus: "COMPLETED" } },
            OR: [
              { consultation: { status: "CANCELLED" } },
              { webinar: { status: "CANCELLED" } },
              { class: { status: "CANCELLED" } },
            ],
          },
        },
      },
    },
    select: {
      id: true,
      marginalPaise: true,
      chargeStatus: true,
      paymentId: true,
      programAssignmentId: true,
      programAssignment: {
        select: {
          program: {
            select: { contract: { select: { organizationId: true } } },
          },
        },
      },
      bookingUtilization: {
        select: {
          payment: {
            select: {
              id: true,
              userId: true,
              appointment: {
                select: { consultation: { select: { cancelledById: true } } },
              },
            },
          },
        },
      },
    },
  });
  recordPage(ctx, charges);
  for (const charge of charges) {
    const { payment } = charge.bookingUtilization;
    // A learner who cancels too late gets nothing back, by the policy.
    if (payment.appointment?.consultation?.cancelledById === payment.userId) {
      continue;
    }
    ctx.findings.push({
      kind: "MEMBER_CHARGE_AFTER_CANCEL",
      programAssignmentId: charge.programAssignmentId,
      organizationId: charge.programAssignment.program.contract.organizationId,
      expectedPaise: 0,
      actualPaise: charge.marginalPaise,
      deltaPaise: charge.marginalPaise,
      details: {
        overageEventId: charge.id,
        chargeStatus: charge.chargeStatus,
        bookingPaymentId: payment.id,
        memberPaymentId: charge.paymentId,
        note: "The booking was cancelled, its own payment is ₹0 because its member pays for it, and no refund was made or is owed. Once the member has paid, refund the booking's payment and their money goes back. While they have not, wait: the charge lapses after 14 days, and the booking's payment is refunded then.",
      },
    });
  }
}

// --- (G): per OrganizationPayout total vs claimed earnings ---
async function stepPayoutTotals(ctx: StepCtx): Promise<void> {
  const ATTACHMENT_EXPECTED_STATUSES = [
    "PENDING",
    "APPROVED",
    "PROCESSING",
    "COMPLETED",
  ] as const;
  const payouts = await ctx.db.organizationPayout.findMany({
    ...pageOptions(),
    where: {
      ...pageWhere(ctx),
      status: { in: [...ATTACHMENT_EXPECTED_STATUSES] },
      ...(ctx.opts.organizationId
        ? { organizationId: ctx.opts.organizationId }
        : {}),
    },
    select: {
      id: true,
      organizationId: true,
      status: true,
      netPayoutPaise: true,
      clawbackAmountPaise: true,
      earnings: {
        select: { orgSharePaise: true, refundedAmountPaise: true },
      },
    },
  });
  recordPage(ctx, payouts);
  // A paid payout's shares fall below it by exactly what was booked on it since: the clawback, the tax given back with
  // it, and the pay the platform bore when the bank confirmed it late. A corrected ruling moves money, never a share.
  const paidIds = payouts.flatMap((p) =>
    p.status === "COMPLETED" ? [p.id] : [],
  );
  const taxGivenBack = await readTaxGivenBackWithShares(ctx.db, paidIds);
  const borneAgain = await readBorneAgain(ctx.db, paidIds);
  for (const p of payouts) {
    const sharesPaise = p.earnings.reduce(
      (acc, e) => acc + e.orgSharePaise - e.refundedAmountPaise,
      0,
    );
    const booked = {
      clawbackPaise:
        p.status === "COMPLETED" ? sumPaise(p.clawbackAmountPaise) : 0,
      taxGivenBackPaise: taxGivenBack.get(p.id) ?? 0,
      borneByPlatformPaise: borneAgain.get(p.id) ?? 0,
    };
    const expected =
      sharesPaise +
      booked.clawbackPaise +
      booked.taxGivenBackPaise +
      booked.borneByPlatformPaise;
    if (expected !== p.netPayoutPaise) {
      ctx.findings.push({
        kind: "ORG_PAYOUT_TOTAL_MISMATCH",
        organizationId: p.organizationId,
        payoutId: p.id,
        expectedPaise: expected,
        actualPaise: p.netPayoutPaise,
        deltaPaise: p.netPayoutPaise - expected,
        details: {
          earningsCount: p.earnings.length,
          sharesPaise,
          ...booked,
          note: "OrganizationPayout.netPayoutPaise diverges from sum(orgShare - refunds) of attached earnings plus, on a COMPLETED one, what is booked as taken back since: its clawback, the tax given back with it and the pay the platform bore on a late confirmation. Only PENDING/APPROVED/PROCESSING/COMPLETED payouts are checked: FAILED, REVERSED and CANCELLED payouts release their earnings back to READY with orgPayoutId cleared, so a zero-earnings total on those is the designed outcome, not drift (#1471).",
        },
      });
    }
  }
  ctx.counts.payoutsChecked += payouts.length;
}

// --- (F): per BillingSubscription activeSeatCount drift (set-based, status=ACTIVE) ---
async function stepSeatCounts(ctx: StepCtx): Promise<void> {
  const subscriptions = await ctx.db.billingSubscription.findMany({
    ...pageOptions(),
    where: {
      ...pageWhere(ctx),
      ...(ctx.opts.organizationId
        ? { contract: { organizationId: ctx.opts.organizationId } }
        : {}),
    },
    select: {
      id: true,
      activeSeatCount: true,
      contractId: true,
      contract: {
        select: { organizationId: true },
      },
    },
  });
  recordPage(ctx, subscriptions);
  ctx.counts.subscriptionsChecked += subscriptions.length;
  if (subscriptions.length === 0) return;

  const contractIds = subscriptions.map((s) => s.contractId);
  const programs = await ctx.db.program.findMany({
    where: {
      contractId: { in: contractIds },
      type: "LICENSED_SEAT",
      status: "ACTIVE",
    },
    select: { id: true, contractId: true },
  });

  const contractByProgramId = new Map<string, string>(
    programs.map((p) => [p.id, p.contractId]),
  );
  const programIds = programs.map((p) => p.id);
  const seatsByContract = new Map<string, number>();

  for (let i = 0; i < programIds.length; i += CHUNK) {
    const counts = await ctx.db.programAssignment.groupBy({
      by: ["programId"],
      where: {
        programId: { in: programIds.slice(i, i + CHUNK) },
        status: "ACTIVE",
        periodEnd: { gte: ctx.now },
      },
      _count: { _all: true },
    });
    for (const row of counts) {
      const contractId = contractByProgramId.get(row.programId);
      if (!contractId) continue;
      seatsByContract.set(
        contractId,
        (seatsByContract.get(contractId) ?? 0) + row._count._all,
      );
    }
  }

  for (const sub of subscriptions) {
    const expected = seatsByContract.get(sub.contractId) ?? 0;
    if (expected !== sub.activeSeatCount) {
      ctx.findings.push({
        kind: "ACTIVE_SEAT_COUNT_DRIFT",
        organizationId: sub.contract.organizationId,
        billingSubscriptionId: sub.id,
        expectedPaise: expected,
        actualPaise: sub.activeSeatCount,
        deltaPaise: sub.activeSeatCount - expected,
        details: {
          unit: "seats",
          note: "BillingSubscription.activeSeatCount disagrees with the count of ACTIVE in-period LICENSED_SEAT ProgramAssignments.",
        },
      });
    }
  }
}

// --- (H3) #776 §C — refund ↔ utilization coherence ---
async function stepRefundCoherence(ctx: StepCtx): Promise<void> {
  const utilizations = await ctx.db.bookingUtilization.findMany({
    ...pageOptions(),
    // A booking the member paid for holds none of the cap, so none can leak.
    where: { ...pageWhere(ctx), payment: orgFundedLegsWhere() },
    select: {
      id: true,
      paymentId: true,
      reversedAt: true,
      payment: {
        select: {
          amountPaise: true,
          refunds: { select: { amountPaise: true, status: true } },
        },
      },
    },
  });
  recordPage(ctx, utilizations);
  for (const u of utilizations) {
    const settledRefunds = u.payment.refunds
      .filter((r) => r.status === "SUCCEEDED")
      .reduce((s, r) => s + r.amountPaise, 0);
    const fullyRefunded =
      u.payment.amountPaise > 0 && settledRefunds >= u.payment.amountPaise;
    const isReversed = u.reversedAt !== null;
    if (fullyRefunded && !isReversed) {
      ctx.findings.push({
        kind: "REFUND_BOOKING_COHERENCE",
        paymentId: u.paymentId,
        expectedPaise: u.payment.amountPaise,
        actualPaise: settledRefunds,
        deltaPaise: settledRefunds - u.payment.amountPaise,
        details: {
          bookingUtilizationId: u.id,
          unit: "paise",
          note: "Payment fully refunded but BookingUtilization not reversed (cap leak).",
        },
      });
    } else if (isReversed && settledRefunds === 0) {
      ctx.findings.push({
        kind: "REFUND_BOOKING_COHERENCE",
        paymentId: u.paymentId,
        expectedPaise: 0,
        actualPaise: u.payment.amountPaise,
        deltaPaise: u.payment.amountPaise,
        details: {
          bookingUtilizationId: u.id,
          unit: "paise",
          note: "BookingUtilization reversed with no SUCCEEDED refund (seat released for free).",
        },
      });
    }
  }
}

// --- (E2) booking-ledger drift (set-based) ---
async function stepEarningsLedger(ctx: StepCtx): Promise<void> {
  const bookingTxns = await ctx.db.ledgerTransaction.findMany({
    ...pageOptions(),
    where: {
      ...pageWhere(ctx),
      kind: "BOOKING",
      paymentId: { not: null },
    },
    select: { id: true, paymentId: true },
  });
  recordPage(ctx, bookingTxns);

  let paymentIds = Array.from(
    new Set(
      bookingTxns.map((t) => t.paymentId).filter((p): p is string => !!p),
    ),
  );
  if (ctx.opts.organizationId) {
    // A journal holds only the payment's id, so the organisation is read from the payment.
    const ofOrganization = await ctx.db.payment.findMany({
      where: {
        id: { in: paymentIds },
        organizationId: ctx.opts.organizationId,
      },
      select: { id: true },
    });
    paymentIds = ofOrganization.map((payment) => payment.id);
  }
  if (paymentIds.length === 0) return;

  // A wallet overage charged later posts its own BOOKING journal, which can sit on another page.
  const paymentIdByTxnId = new Map<string, string>();
  for (let i = 0; i < paymentIds.length; i += CHUNK) {
    const txns = await ctx.db.ledgerTransaction.findMany({
      where: {
        kind: "BOOKING",
        paymentId: { in: paymentIds.slice(i, i + CHUNK) },
      },
      select: { id: true, paymentId: true },
    });
    for (const txn of txns) {
      if (txn.paymentId) paymentIdByTxnId.set(txn.id, txn.paymentId);
    }
  }
  const txnIds = [...paymentIdByTxnId.keys()];

  const journalByPaymentId = new Map<string, number>();
  for (let i = 0; i < txnIds.length; i += CHUNK) {
    const creditSums = await ctx.db.ledgerEntry.groupBy({
      by: ["transactionId"],
      where: {
        transactionId: { in: txnIds.slice(i, i + CHUNK) },
        direction: "CREDIT",
        account: {
          kind: { in: ["PLATFORM_FEE", "EXPERT_PAYABLE", "ORG_PAYABLE"] },
        },
      },
      _sum: { amountPaise: true },
    });
    for (const row of creditSums) {
      const pid = paymentIdByTxnId.get(row.transactionId);
      if (!pid) continue;
      journalByPaymentId.set(
        pid,
        (journalByPaymentId.get(pid) ?? 0) + sumPaise(row._sum.amountPaise),
      );
    }
  }

  const cacheByPaymentId = new Map<string, number>();
  for (let i = 0; i < paymentIds.length; i += CHUNK) {
    const slice = paymentIds.slice(i, i + CHUNK);
    const [ceRows, oeRows, overageRows] = await Promise.all([
      ctx.db.expertEarnings.groupBy({
        by: ["paymentId"],
        where: { paymentId: { in: slice } },
        _sum: { platformFeePaise: true, expertSharePaise: true },
      }),
      ctx.db.organizationEarnings.groupBy({
        by: ["paymentId"],
        where: { paymentId: { in: slice } },
        _sum: { orgSharePaise: true },
      }),
      ctx.db.overageEvent.findMany({
        where: {
          overageBehavior: "CHARGE_ORG",
          surchargePaise: { gt: 0 },
          // A refund reverses the event but leaves the booking journal as posted.
          chargeStatus: { not: "FAILED" },
          bookingUtilization: { paymentId: { in: slice } },
        },
        select: {
          surchargePaise: true,
          paymentId: true,
          bookingUtilization: { select: { paymentId: true } },
        },
      }),
    ]);
    for (const ce of ceRows) {
      if (!ce.paymentId) continue;
      cacheByPaymentId.set(
        ce.paymentId,
        (cacheByPaymentId.get(ce.paymentId) ?? 0) +
          sumPaise(ce._sum.platformFeePaise) +
          sumPaise(ce._sum.expertSharePaise),
      );
    }
    for (const oe of oeRows) {
      if (!oe.paymentId) continue;
      cacheByPaymentId.set(
        oe.paymentId,
        (cacheByPaymentId.get(oe.paymentId) ?? 0) +
          sumPaise(oe._sum.orgSharePaise),
      );
    }
    for (const ov of overageRows) {
      const pid = ov.bookingUtilization.paymentId;
      // An overage accrued on a child payment has its own journal, outside the booking's.
      if (ov.paymentId && ov.paymentId !== pid) continue;
      cacheByPaymentId.set(
        pid,
        (cacheByPaymentId.get(pid) ?? 0) + sumPaise(ov.surchargePaise),
      );
    }
  }

  for (const paymentId of paymentIds) {
    const journalEarnings = journalByPaymentId.get(paymentId) ?? 0;
    const cacheEarnings = cacheByPaymentId.get(paymentId) ?? 0;
    if (journalEarnings !== cacheEarnings) {
      ctx.findings.push({
        kind: "EARNINGS_LEDGER_DRIFT",
        paymentId,
        expectedPaise: journalEarnings,
        actualPaise: cacheEarnings,
        deltaPaise: cacheEarnings - journalEarnings,
        details: {
          unit: "paise",
          note: "Cached Earnings amounts (ExpertEarnings.platformFee+expertShare + OrganizationEarnings.orgShare) do not match the booking journals' PLATFORM_FEE+EXPERT_PAYABLE+ORG_PAYABLE credits.",
        },
      });
    }
  }
}

// --- #773/#778 §G — earnings-bearing payments with no booking journal txn ---
async function stepUnjournaledEarnings(ctx: StepCtx): Promise<void> {
  // Earnings first: a row and its booking journal commit in one transaction, so
  // any earnings row read here has its journal visible to the read below.
  // A ₹0 booking moves no money and has no journal; any gross or charge needs one.
  const earningsPaymentRows = await ctx.db.expertEarnings.groupBy({
    by: ["paymentId"],
    where: {
      OR: [
        { grossAmountPaise: { gt: 0 } },
        { payment: { amountPaise: { gt: 0 } } },
      ],
      ...(ctx.cursor ? { paymentId: { gt: ctx.cursor } } : {}),
      ...(ctx.opts.organizationId
        ? { payment: { organizationId: ctx.opts.organizationId } }
        : {}),
    },
    orderBy: { paymentId: "asc" },
    take: RECONCILE_PAGE_SIZE,
  });
  if (earningsPaymentRows.length === RECONCILE_PAGE_SIZE)
    ctx.nextCursor = earningsPaymentRows.at(-1)?.paymentId;
  const bookingTxns = await ctx.db.ledgerTransaction.findMany({
    where: {
      kind: "BOOKING",
      paymentId: { in: earningsPaymentRows.map((row) => row.paymentId) },
    },
    select: { paymentId: true },
  });
  const coveredPaymentIds = new Set(
    bookingTxns.map((t) => t.paymentId).filter((p): p is string => !!p),
  );
  const unjournaled = earningsPaymentRows.filter(
    (e) => e.paymentId && !coveredPaymentIds.has(e.paymentId),
  );
  const earningsPaymentsWithoutBookingTxn = unjournaled.length;
  for (const { paymentId } of unjournaled) {
    ctx.findings.push({
      kind: "EARNINGS_WITHOUT_BOOKING_TXN",
      paymentId,
      expectedPaise: 1,
      actualPaise: 0,
      deltaPaise: -1,
      details: {
        unit: "transactions",
        note: "Earnings-bearing payment has no BOOKING ledger transaction.",
      },
    });
  }
  ctx.counts.earningsPaymentsWithoutBookingTxn +=
    earningsPaymentsWithoutBookingTxn;
}

// --- #812 — a reversed earning with no REFUND ledger transaction ---
async function stepReversedEarnings(ctx: StepCtx): Promise<void> {
  const reversedEarnings = await ctx.db.expertEarnings.findMany({
    ...pageOptions(),
    where: {
      ...pageWhere(ctx),
      refundedSharePaise: { gt: 0 },
      ...(ctx.opts.organizationId
        ? { payment: { organizationId: ctx.opts.organizationId } }
        : {}),
    },
    select: {
      id: true,
      paymentId: true,
      refundedSharePaise: true,
      payment: { select: { organizationId: true } },
    },
  });
  recordPage(ctx, reversedEarnings);
  const reversedPaymentIds = reversedEarnings
    .map((r) => r.paymentId)
    .filter((p): p is string => !!p);
  const refundTxns = await ctx.db.ledgerTransaction.findMany({
    where: { kind: "REFUND", paymentId: { in: reversedPaymentIds } },
    select: { paymentId: true },
  });
  const refundedPaymentIds = new Set(
    refundTxns.map((t) => t.paymentId).filter((p): p is string => !!p),
  );
  for (const rev of reversedEarnings) {
    if (!rev.paymentId) continue;
    if (!refundedPaymentIds.has(rev.paymentId)) {
      ctx.findings.push({
        kind: "REVERSED_EARNING_WITHOUT_REFUND_TXN",
        paymentId: rev.paymentId,
        organizationId: rev.payment?.organizationId ?? undefined,
        expectedPaise: rev.refundedSharePaise,
        actualPaise: 0,
        deltaPaise: rev.refundedSharePaise,
        details: {
          expertEarningsId: rev.id,
          note: "ExpertEarnings.refundedSharePaise > 0 but no REFUND ledger transaction for this payment.",
        },
      });
    }
  }
}

// --- #812 — a COMPLETED OrganizationPayout with no ORG_PAYOUT ledger transaction ---
async function stepCompletedOrgPayouts(ctx: StepCtx): Promise<void> {
  const completedPayouts = await ctx.db.organizationPayout.findMany({
    ...pageOptions(),
    where: {
      ...pageWhere(ctx),
      status: "COMPLETED",
      ...(ctx.opts.organizationId
        ? { organizationId: ctx.opts.organizationId }
        : {}),
    },
    select: { id: true, organizationId: true, netPayoutPaise: true },
  });
  recordPage(ctx, completedPayouts);
  const orgPayoutTxns = await ctx.db.ledgerTransaction.findMany({
    where: {
      idempotencyKey: {
        in: completedPayouts.map((po) => `orgpayout:${po.id}`),
      },
    },
    select: { idempotencyKey: true },
  });
  const orgPayoutTxnKeys = new Set(orgPayoutTxns.map((t) => t.idempotencyKey));
  for (const po of completedPayouts) {
    if (!orgPayoutTxnKeys.has(`orgpayout:${po.id}`)) {
      ctx.findings.push({
        kind: "COMPLETED_PAYOUT_WITHOUT_LEDGER_TXN",
        organizationId: po.organizationId,
        payoutId: po.id,
        expectedPaise: po.netPayoutPaise,
        actualPaise: 0,
        deltaPaise: po.netPayoutPaise,
        details: {
          scope: "org",
          note: "OrganizationPayout.status=COMPLETED but no ORG_PAYOUT ledger transaction.",
        },
      });
    }
  }
}

// --- #1408 — clawback dual-write gap ---
async function stepClawbackGap(ctx: StepCtx): Promise<void> {
  const clawedBackPayouts = await ctx.db.organizationPayout.findMany({
    ...pageOptions(),
    where: {
      ...pageWhere(ctx),
      clawbackAmountPaise: { gt: 0 },
      ...(ctx.opts.organizationId
        ? { organizationId: ctx.opts.organizationId }
        : {}),
    },
    select: { id: true, organizationId: true, clawbackAmountPaise: true },
  });
  recordPage(ctx, clawedBackPayouts);
  if (clawedBackPayouts.length === 0) return;
  const clawbackPostedByPayout = new Map<string, number>();
  for (let i = 0; i < clawedBackPayouts.length; i += CHUNK) {
    const clawbackTxns = await ctx.db.ledgerTransaction.findMany({
      where: {
        payoutId: {
          in: clawedBackPayouts.slice(i, i + CHUNK).map((po) => po.id),
        },
        idempotencyKey: { startsWith: "clawback:" },
      },
      select: {
        payoutId: true,
        // The ORG_PAYABLE credit is the same in the CASH and ORG_RECEIVABLE shapes.
        entries: {
          where: { direction: "CREDIT", account: { kind: "ORG_PAYABLE" } },
          select: { amountPaise: true },
        },
      },
    });
    for (const t of clawbackTxns) {
      if (!t.payoutId) continue;
      const posted = t.entries.reduce((sum, e) => {
        const paise = Number(e.amountPaise);
        if (!Number.isSafeInteger(paise)) {
          throw new Error(
            `clawback posting for payout ${t.payoutId} has amountPaise=${e.amountPaise}, outside the safe-integer range.`,
          );
        }
        return sum + paise;
      }, 0);
      clawbackPostedByPayout.set(
        t.payoutId,
        (clawbackPostedByPayout.get(t.payoutId) ?? 0) + posted,
      );
    }
  }
  ctx.findings.push(
    ...clawbackDualWriteGapFindings(clawedBackPayouts, clawbackPostedByPayout),
  );
}

// --- #813 — COMPLETED ExpertPayout without PAYOUT ledger transaction ---
async function stepExpertPayouts(ctx: StepCtx): Promise<void> {
  const completedExpertPayouts = await ctx.db.expertPayout.findMany({
    ...pageOptions(),
    where: {
      ...pageWhere(ctx),
      status: "COMPLETED",
      amountPaise: { gt: 0 },
    },
    select: { id: true, amountPaise: true },
  });
  recordPage(ctx, completedExpertPayouts);
  const expertPayoutTxns = await ctx.db.ledgerTransaction.findMany({
    where: {
      idempotencyKey: {
        in: completedExpertPayouts.map((p) => `payout:${p.id}`),
      },
    },
    select: { idempotencyKey: true },
  });
  const expertPayoutTxnKeys = new Set(
    expertPayoutTxns.map((t) => t.idempotencyKey),
  );
  for (const p of completedExpertPayouts) {
    if (!expertPayoutTxnKeys.has(`payout:${p.id}`)) {
      ctx.findings.push({
        kind: "COMPLETED_PAYOUT_WITHOUT_LEDGER_TXN",
        payoutId: p.id,
        expectedPaise: p.amountPaise,
        actualPaise: 0,
        deltaPaise: p.amountPaise,
        details: {
          scope: "expert",
          note: "ExpertPayout.status=COMPLETED but no PAYOUT ledger transaction.",
        },
      });
    }
  }
}

// --- (P) #778 §C/§G — split-sums-to-the-paise ---
async function stepSplitSums(ctx: StepCtx): Promise<void> {
  const ceAgg = await ctx.db.expertEarnings.groupBy({
    by: ["paymentId"],
    where: {
      ...(ctx.cursor ? { paymentId: { gt: ctx.cursor } } : {}),
      ...(ctx.opts.organizationId
        ? { payment: { organizationId: ctx.opts.organizationId } }
        : {}),
    },
    orderBy: { paymentId: "asc" },
    take: RECONCILE_PAGE_SIZE,
    _sum: { platformFeePaise: true, expertSharePaise: true },
  });
  if (ceAgg.length === RECONCILE_PAGE_SIZE)
    ctx.nextCursor = ceAgg.at(-1)?.paymentId;
  const paymentIdsWithCe = ceAgg
    .map((r) => r.paymentId)
    .filter((p): p is string => !!p);
  const oeAgg = await ctx.db.organizationEarnings.groupBy({
    by: ["paymentId"],
    _sum: { orgSharePaise: true },
    where: { paymentId: { in: paymentIdsWithCe } },
  });
  const oeByPayment = new Map(
    oeAgg.map((r) => [r.paymentId, sumPaise(r._sum.orgSharePaise)]),
  );
  const grossById = new Map<
    string,
    { id: string; originalAmountPaise: number; organizationId: string | null }
  >();
  for (let i = 0; i < paymentIdsWithCe.length; i += CHUNK) {
    const rows = await ctx.db.payment.findMany({
      where: { id: { in: paymentIdsWithCe.slice(i, i + CHUNK) } },
      select: { id: true, originalAmountPaise: true, organizationId: true },
    });
    for (const p of rows) grossById.set(p.id, p);
  }
  ctx.counts.paymentsChecked += grossById.size;
  for (const row of ceAgg) {
    if (!row.paymentId) continue;
    const p = grossById.get(row.paymentId);
    if (!p) continue;
    const splitSum =
      sumPaise(row._sum.platformFeePaise) +
      sumPaise(row._sum.expertSharePaise) +
      (oeByPayment.get(row.paymentId) ?? 0);
    if (splitSum !== p.originalAmountPaise) {
      ctx.findings.push({
        kind: "SPLIT_SUM_MISMATCH",
        paymentId: p.id,
        organizationId: p.organizationId ?? undefined,
        expectedPaise: p.originalAmountPaise,
        actualPaise: splitSum,
        deltaPaise: splitSum - p.originalAmountPaise,
        details: {
          unit: "paise",
          note: "Σ(platform fee + expert shares + org shares) diverges from Payment.originalAmountPaise — a split leaked or minted paise (#778 §C).",
        },
      });
    }
  }
}

type MemberOverageEventRow = {
  id: string;
  chargeStatus: string;
  basePaise: number;
  marginalPaise: number;
  paymentId: string | null;
  settledAt: Date | null;
  payment: {
    paymentStatus: string;
    amountPaise: number;
    parentPaymentId: string | null;
    organizationId: string | null;
  } | null;
  creditNote?: { subtotalPaise: number | bigint } | null;
};

function inspectOverageEventLedgerState(
  ev: MemberOverageEventRow,
  txnKeys: Set<string>,
  recarveReversalAmounts: Map<string, number>,
  /** What each paid charge gave back for sessions never held, on events of their own. */
  returnedParts: Map<string, number>,
  creditNoteByOverageEventId: Map<
    string,
    { id: string; subtotalPaise: number | bigint }
  >,
  findings: StepCtx["findings"],
): void {
  const hasTxn = !!ev.paymentId && txnKeys.has(`overage:${ev.paymentId}`);
  const flag = (
    note: string,
    expected = ev.marginalPaise,
    actual = ev.payment?.amountPaise ?? 0,
  ) =>
    findings.push({
      kind: "OVERAGE_SETTLEMENT_MISMATCH",
      paymentId: ev.paymentId ?? undefined,
      organizationId: ev.payment?.organizationId ?? undefined,
      expectedPaise: expected,
      actualPaise: actual,
      deltaPaise: actual - expected,
      details: {
        overageEventId: ev.id,
        chargeStatus: ev.chargeStatus,
        unit: "paise",
        note,
      },
    });

  if (ev.chargeStatus === "CHARGED") {
    const paidPaise = ev.marginalPaise + (returnedParts.get(ev.id) ?? 0);
    if (ev.payment?.paymentStatus !== "SUCCEEDED") {
      flag("CHARGED member overage without a SUCCEEDED side-payment.");
    } else if (!hasTxn) {
      flag(
        "CHARGED member overage but no overage:<sidePaymentId> ledger txn — the capture was never journaled.",
      );
    } else if (ev.payment.amountPaise !== paidPaise) {
      flag(
        "Side-payment amount diverges from the event's marginalPaise and the parts it gave back.",
        paidPaise,
      );
    } else if (!ev.settledAt) {
      flag("CHARGED member overage missing settledAt.");
    }
  } else if (
    (ev.chargeStatus === "PENDING" || ev.chargeStatus === "FAILED") &&
    hasTxn
  ) {
    flag(
      "Un-collected member overage has an overage ledger txn — money posted without a CHARGED event.",
    );
  }

  if (
    !ev.paymentId ||
    !recarveReversalAmounts.has(`overage-recarve-invoice:${ev.paymentId}`)
  ) {
    return;
  }

  const reversalPaise = recarveReversalAmounts.get(
    `overage-recarve-invoice:${ev.paymentId}`,
  );
  const creditNote =
    ev.creditNote ?? creditNoteByOverageEventId.get(ev.id) ?? null;
  if (reversalPaise === undefined || reversalPaise <= 0) {
    flag(
      "overage-recarve-invoice ledger reversal has non-positive DEBIT sum.",
      ev.basePaise,
      reversalPaise ?? 0,
    );
  } else if (!creditNote) {
    flag(
      "overage-recarve-invoice ledger reversal exists without a corresponding CreditNote on the OverageEvent.",
      reversalPaise,
      0,
    );
  } else if (Number(creditNote.subtotalPaise) !== reversalPaise) {
    flag(
      `CreditNote subtotalPaise (${Number(creditNote.subtotalPaise)}) does not match overage-recarve-invoice ledger reversal (${reversalPaise}).`,
      reversalPaise,
      Number(creditNote.subtotalPaise),
    );
  }
}

async function loadRecarveCreditNotes(
  memberEvents: MemberOverageEventRow[],
  db: SnapshotTx,
  recarveReversalAmounts: Map<string, number>,
): Promise<Map<string, { id: string; subtotalPaise: number | bigint }>> {
  const creditNoteByOverageEventId = new Map<
    string,
    { id: string; subtotalPaise: number | bigint }
  >();
  if (recarveReversalAmounts.size === 0) {
    return creditNoteByOverageEventId;
  }
  const recarveEventIds = memberEvents
    .filter(
      (e) =>
        !!e.paymentId &&
        recarveReversalAmounts.has(`overage-recarve-invoice:${e.paymentId}`),
    )
    .map((e) => e.id);
  if (recarveEventIds.length === 0) return creditNoteByOverageEventId;

  const notes = await db.creditNote.findMany({
    // A note a booking's refund made has a journal of its own.
    where: { overageEventId: { in: recarveEventIds }, overageRefundId: null },
    select: { id: true, overageEventId: true, subtotalPaise: true },
  });
  for (const cn of notes) {
    if (cn.overageEventId) {
      creditNoteByOverageEventId.set(cn.overageEventId, cn);
    }
  }
  return creditNoteByOverageEventId;
}

/** The parts of charges given back after they were paid, for sessions never held; read only for a charge below its payment. */
async function partsNeverHeldOf(
  db: SnapshotTx,
  events: MemberOverageEventRow[],
): Promise<Map<string, number>> {
  const returned = new Map<string, number>();
  const lowered = events.filter(
    (e) =>
      e.chargeStatus === "CHARGED" &&
      e.payment &&
      e.payment.amountPaise > e.marginalPaise,
  );
  if (lowered.length === 0) return returned;
  const parts = await db.overageEvent.findMany({
    where: {
      // One cancelled before the member paid was never in the payment.
      settledAt: { not: null },
      OR: lowered.map((e) => ({
        batchKey: { startsWith: `${GIVEN_BACK_KEY_PREFIX}${e.id}:` },
      })),
    },
    select: { batchKey: true, marginalPaise: true },
  });
  for (const { batchKey, marginalPaise } of parts) {
    const id = batchKey?.split(":")[1] ?? "";
    returned.set(id, (returned.get(id) ?? 0) + marginalPaise);
  }
  return returned;
}

// --- (Q) #775/#782/#1900 — CHARGE_MEMBER overage settlement coherence ---
async function stepOverageSettlement(ctx: StepCtx): Promise<void> {
  const memberEvents = await ctx.db.overageEvent.findMany({
    ...pageOptions(),
    where: {
      ...pageWhere(ctx),
      overageBehavior: "CHARGE_MEMBER",
      ...(ctx.opts.organizationId
        ? {
            programAssignment: {
              program: {
                contract: { organizationId: ctx.opts.organizationId },
              },
            },
          }
        : {}),
    },
    select: {
      id: true,
      chargeStatus: true,
      basePaise: true,
      marginalPaise: true,
      paymentId: true,
      settledAt: true,
      payment: {
        select: {
          paymentStatus: true,
          amountPaise: true,
          parentPaymentId: true,
          organizationId: true,
        },
      },
    },
  });
  recordPage(ctx, memberEvents);
  const sideIds = memberEvents
    .map((e) => e.paymentId)
    .filter((p): p is string => !!p);
  const txnKeys = new Set<string>();
  const recarveReversalAmounts = new Map<string, number>();
  for (let i = 0; i < sideIds.length; i += CHUNK) {
    const slice = sideIds.slice(i, i + CHUNK);
    const overageTxns = await ctx.db.ledgerTransaction.findMany({
      where: {
        idempotencyKey: {
          in: [
            ...slice.map((id) => `overage:${id}`),
            ...slice.map((id) => `overage-recarve-invoice:${id}`),
          ],
        },
      },
      select: {
        idempotencyKey: true,
        entries: {
          where: { direction: "DEBIT" },
          select: { amountPaise: true },
        },
      },
    });
    for (const t of overageTxns) {
      if (t.idempotencyKey.startsWith("overage-recarve-invoice:")) {
        const debitSum = t.entries.reduce(
          (s, p) => s + Number(p.amountPaise),
          0,
        );
        recarveReversalAmounts.set(t.idempotencyKey, debitSum);
      } else {
        txnKeys.add(t.idempotencyKey);
      }
    }
  }
  const creditNoteByOverageEventId = await loadRecarveCreditNotes(
    memberEvents,
    ctx.db,
    recarveReversalAmounts,
  );
  const returnedParts = await partsNeverHeldOf(ctx.db, memberEvents);
  for (const ev of memberEvents) {
    inspectOverageEventLedgerState(
      ev,
      txnKeys,
      recarveReversalAmounts,
      returnedParts,
      creditNoteByOverageEventId,
      ctx.findings,
    );
  }
}

// --- a parked capture's UNAPPLIED_RECEIPTS balance matches what is still owed back ---
async function stepUnappliedReceipts(ctx: StepCtx): Promise<void> {
  const parked = await ctx.db.ledgerTransaction.groupBy({
    by: ["paymentId"],
    where: {
      kind: "UNAPPLIED_RECEIPT",
      paymentId: ctx.cursor ? { gt: ctx.cursor } : { not: null },
    },
    orderBy: { paymentId: "asc" },
    take: RECONCILE_PAGE_SIZE,
  });
  if (parked.length === RECONCILE_PAGE_SIZE)
    ctx.nextCursor = parked.at(-1)?.paymentId ?? undefined;
  const paymentIds = parked
    .map((t) => t.paymentId)
    .filter((p): p is string => !!p);

  for (let i = 0; i < paymentIds.length; i += CHUNK) {
    const slice = paymentIds.slice(i, i + CHUNK);
    const balances = await unappliedBalances(slice, ctx.db);
    const settled = await settledRefundTotals(slice, ctx.db);
    for (const paymentId of slice) {
      const refundedPaise = settled.get(paymentId);
      const balance = balances.get(paymentId);
      if (refundedPaise === undefined || !balance) continue;
      // A recovered capture released its remainder; otherwise each settled refund returned its share.
      const expectedPaise =
        balance.releasedPaise > 0
          ? 0
          : Math.max(0, balance.parkedPaise - refundedPaise);
      if (balance.owedPaise === expectedPaise) continue;
      ctx.findings.push({
        kind: "UNAPPLIED_RECEIPTS_RESIDUE",
        paymentId,
        expectedPaise,
        actualPaise: balance.owedPaise,
        deltaPaise: balance.owedPaise - expectedPaise,
        details: {
          unit: "paise",
          note: "A parked capture's UNAPPLIED_RECEIPTS balance differs from the captured amount less its settled refunds (positive: a settled refund never posted its clearing entry).",
        },
      });
    }
  }
}

type UnappliedBalance = {
  parkedPaise: number;
  releasedPaise: number;
  owedPaise: number;
};

/** Per payment: paise parked, paise released into a booking, and the net still held. */
async function unappliedBalances(
  paymentIds: string[],
  db: SnapshotTx,
): Promise<Map<string, UnappliedBalance>> {
  const entries = await db.ledgerEntry.findMany({
    where: {
      account: { kind: "UNAPPLIED_RECEIPTS" },
      transaction: { paymentId: { in: paymentIds } },
    },
    select: {
      direction: true,
      amountPaise: true,
      transaction: { select: { paymentId: true, kind: true } },
    },
  });
  const balances = new Map<string, UnappliedBalance>();
  for (const e of entries) {
    const paymentId = e.transaction.paymentId;
    if (!paymentId) continue;
    const paise = sumPaise(e.amountPaise);
    const b = balances.get(paymentId) ?? {
      parkedPaise: 0,
      releasedPaise: 0,
      owedPaise: 0,
    };
    if (e.direction === "CREDIT") {
      b.parkedPaise += paise;
      b.owedPaise += paise;
    } else {
      if (e.transaction.kind === "UNAPPLIED_RECEIPT") b.releasedPaise += paise;
      b.owedPaise -= paise;
    }
    balances.set(paymentId, b);
  }
  return balances;
}

/** Settled refund paise per payment, only for payments with no refund still in flight. */
async function settledRefundTotals(
  paymentIds: string[],
  db: SnapshotTx,
): Promise<Map<string, number>> {
  const refunds = await db.refund.findMany({
    where: { paymentId: { in: paymentIds }, deletedAt: null },
    select: {
      paymentId: true,
      status: true,
      cascadedAt: true,
      amountPaise: true,
    },
  });
  // Credit restorations (0 paise) settle in place and never cascade.
  const inFlight = (r: (typeof refunds)[number]) =>
    r.status === "PENDING" ||
    (r.status === "SUCCEEDED" &&
      r.cascadedAt === null &&
      sumPaise(r.amountPaise) > 0);
  const open = new Set(refunds.filter(inFlight).map((r) => r.paymentId));
  const totals = new Map<string, number>();
  for (const r of refunds) {
    if (r.status !== "SUCCEEDED" || open.has(r.paymentId)) continue;
    totals.set(
      r.paymentId,
      (totals.get(r.paymentId) ?? 0) + sumPaise(r.amountPaise),
    );
  }
  return totals;
}

// --- PENDING_TRUST park watchdog ---
// A park is released only when its sponsor is verified or pays an invoice, so
// one that does neither withholds earnings forever. Report parks older than
// 24h per sponsor (graded on the oldest row's createdAt, which is conservative
// for a row re-parked from HELD). Detect-only: age must never release a park.
export const PENDING_TRUST_PARK_STALE_MS = 24 * 60 * 60 * 1000;

/** One PENDING_TRUST row, normalised across the two earnings tables. */
export type PendingTrustParkRow = {
  earningId: string;
  /** The org that owes the invoice (the park's key), not the host org. */
  sponsorOrganizationId: string;
  amountPaise: number;
  createdAt: Date;
};

export type PendingTrustParkGroup = {
  organizationId: string;
  earningCount: number;
  parkedPaise: number;
  oldestCreatedAt: Date;
  sampleEarningIds: string[];
};

/** Group parked rows by sponsor, largest withheld amount first. */
export function groupPendingTrustParks(
  rows: PendingTrustParkRow[],
): PendingTrustParkGroup[] {
  const byOrg = new Map<string, PendingTrustParkGroup>();
  for (const row of rows) {
    let g = byOrg.get(row.sponsorOrganizationId);
    if (!g) {
      g = {
        organizationId: row.sponsorOrganizationId,
        earningCount: 0,
        parkedPaise: 0,
        oldestCreatedAt: row.createdAt,
        sampleEarningIds: [],
      };
      byOrg.set(row.sponsorOrganizationId, g);
    }
    g.earningCount += 1;
    g.parkedPaise += row.amountPaise;
    if (row.createdAt < g.oldestCreatedAt) g.oldestCreatedAt = row.createdAt;
    if (g.sampleEarningIds.length < 10) g.sampleEarningIds.push(row.earningId);
  }
  return [...byOrg.values()].sort((a, b) => b.parkedPaise - a.parkedPaise);
}

async function stepPendingTrustParks(ctx: StepCtx): Promise<void> {
  const organizations = await ctx.db.organization.findMany({
    ...pageOptions(),
    where: {
      ...pageWhere(ctx),
      ...(ctx.opts.organizationId ? { id: ctx.opts.organizationId } : {}),
    },
    select: { id: true },
  });
  recordPage(ctx, organizations);
  const organizationIds = organizations.map((organization) => organization.id);
  ctx.counts.orgsChecked += organizations.length;
  const cutoff = new Date(ctx.now.getTime() - PENDING_TRUST_PARK_STALE_MS);
  const [expertParks, orgParks] = await Promise.all([
    ctx.db.expertEarnings.findMany({
      where: {
        status: "PENDING_TRUST",
        createdAt: { lte: cutoff },
        payment: { organizationId: { in: organizationIds } },
      },
      select: {
        id: true,
        expertSharePaise: true,
        createdAt: true,
        payment: { select: { organizationId: true } },
      },
    }),
    ctx.db.organizationEarnings.findMany({
      where: {
        status: "PENDING_TRUST",
        createdAt: { lte: cutoff },
        OR: [
          { payment: { organizationId: { in: organizationIds } } },
          {
            payment: { organizationId: null },
            organizationId: { in: organizationIds },
          },
        ],
      },
      select: {
        id: true,
        organizationId: true,
        orgSharePaise: true,
        createdAt: true,
        payment: { select: { organizationId: true } },
      },
    }),
  ]);

  const rows: PendingTrustParkRow[] = [];
  for (const ce of expertParks) {
    // No sponsor org means the gate never parked it.
    if (!ce.payment.organizationId) continue;
    rows.push({
      earningId: ce.id,
      sponsorOrganizationId: ce.payment.organizationId,
      amountPaise: sumPaise(ce.expertSharePaise),
      createdAt: ce.createdAt,
    });
  }
  for (const oe of orgParks) {
    rows.push({
      earningId: oe.id,
      sponsorOrganizationId: oe.payment.organizationId ?? oe.organizationId,
      amountPaise: sumPaise(oe.orgSharePaise),
      createdAt: oe.createdAt,
    });
  }

  for (const g of groupPendingTrustParks(rows)) {
    ctx.findings.push({
      kind: "PENDING_TRUST_PARK_STALE",
      organizationId: g.organizationId,
      expectedPaise: g.parkedPaise,
      actualPaise: 0,
      deltaPaise: g.parkedPaise,
      details: {
        unit: "paise",
        scope: "pending-trust-park",
        earningCount: g.earningCount,
        oldestCreatedAt: g.oldestCreatedAt.toISOString(),
        ageHours: Math.round(
          (ctx.now.getTime() - g.oldestCreatedAt.getTime()) / 3_600_000,
        ),
        sampleEarningIds: g.sampleEarningIds,
        note: "PENDING_TRUST earnings parked past 24h. Never auto-released on age. Unblock by verifying the sponsoring org (status=ACTIVE) or having it pay one invoice; otherwise it needs an operator decision.",
      },
    });
  }
}

const EMPTY_COUNTS: ReconcileCounts = {
  orgsChecked: 0,
  accountsChecked: 0,
  assignmentsChecked: 0,
  subscriptionsChecked: 0,
  paymentsChecked: 0,
  payoutsChecked: 0,
  earningsPaymentsWithoutBookingTxn: 0,
};

/** True when the row belongs to a run that is still being advanced. */
function isReconcileRunInProgress(row: { summary: unknown }): boolean {
  return z.object({ status: z.literal("RUNNING") }).safeParse(row.summary)
    .success;
}

// --- referral-credit liability == Σ remaining of VESTED credits that posted a vest journal ---
async function stepReferralCreditLiability(ctx: StepCtx): Promise<void> {
  // One snapshot for both reads, so a vest committing between them is not drift.
  const sums = await ctx.db.ledgerEntry.groupBy({
    by: ["direction"],
    where: {
      accountId: ledgerAccountId({ kind: "REFERRAL_CREDIT_LIABILITY" }),
    },
    _sum: { amountPaise: true },
  });
  const vested = await ctx.db.referralCredit.aggregate({
    where: { state: "VESTED", vestedAt: { not: null } },
    _sum: { remainingAmountPaise: true },
  });
  let ledgerOwed = 0;
  for (const row of sums) {
    const amt = sumPaise(row._sum.amountPaise);
    ledgerOwed += row.direction === "CREDIT" ? amt : -amt;
  }
  const expected = sumPaise(vested._sum.remainingAmountPaise);
  if (expected !== ledgerOwed) {
    ctx.findings.push({
      kind: "REFERRAL_CREDIT_LIABILITY_DRIFT",
      expectedPaise: expected,
      actualPaise: ledgerOwed,
      deltaPaise: ledgerOwed - expected,
    });
  }
}

// Checkpoints store the step name, so reordering or inserting steps cannot resume the wrong comparison.
const STEPS: readonly (readonly [string, (ctx: StepCtx) => Promise<void>])[] = [
  ["walletBalance", stepWalletBalance],
  ["assignmentMeters", stepAssignmentMeters],
  ["overageIntegrity", stepOverageIntegrity],
  ["payoutTotals", stepPayoutTotals],
  ["seatCounts", stepSeatCounts],
  [
    "refundCoherence",
    async (ctx) => {
      if (!ctx.opts.organizationId) await stepRefundCoherence(ctx);
    },
  ],
  ["earningsLedger", stepEarningsLedger],
  ["unjournaledEarnings", stepUnjournaledEarnings],
  ["reversedEarnings", stepReversedEarnings],
  ["completedOrgPayouts", stepCompletedOrgPayouts],
  ["clawbackGap", stepClawbackGap],
  [
    "expertPayouts",
    async (ctx) => {
      if (!ctx.opts.organizationId) await stepExpertPayouts(ctx);
    },
  ],
  ["splitSums", stepSplitSums],
  ["overageSettlement", stepOverageSettlement],
  ["pendingTrustParks", stepPendingTrustParks],
  [
    "referralCreditLiability",
    async (ctx) => {
      if (!ctx.opts.organizationId) await stepReferralCreditLiability(ctx);
    },
  ],
  [
    "unappliedReceipts",
    async (ctx) => {
      if (!ctx.opts.organizationId) await stepUnappliedReceipts(ctx);
    },
  ],
  [
    "orgInvoiceGst",
    async (ctx) => {
      ctx.findings.push(
        ...(await orgInvoiceGstFindings(ctx.opts.organizationId, ctx.db, {
          afterId: ctx.cursor,
          size: RECONCILE_PAGE_SIZE,
          onPage: (ids) => {
            if (ids.length === RECONCILE_PAGE_SIZE) ctx.nextCursor = ids.at(-1);
          },
        })),
      );
    },
  ],
  [
    "walletOverageGst",
    async (ctx) => {
      ctx.findings.push(
        ...(await walletOverageGstFindings(ctx.opts.organizationId, ctx.db, {
          afterId: ctx.cursor,
          size: RECONCILE_PAGE_SIZE,
          onPage: (ids) => {
            if (ids.length === RECONCILE_PAGE_SIZE) ctx.nextCursor = ids.at(-1);
          },
        })),
      );
    },
  ],
  [
    "staleClawbacks",
    async (ctx) => {
      const accounts = await ctx.db.ledgerAccount.findMany({
        ...pageOptions(),
        where: {
          ...pageWhere(ctx),
          kind: {
            in: ctx.opts.organizationId
              ? ["ORG_PAYABLE"]
              : ["EXPERT_RECEIVABLE", "ORG_PAYABLE"],
          },
          ...(ctx.opts.organizationId
            ? { organizationId: ctx.opts.organizationId }
            : {}),
        },
        select: { id: true },
      });
      recordPage(ctx, accounts);
      ctx.findings.push(
        ...(await staleClawbackFindings(
          ctx.now,
          ctx.opts.organizationId,
          ctx.db,
          accounts.map((account) => account.id),
        )),
      );
    },
  ],
  ["memberChargeAfterCancel", stepMemberChargeAfterCancel],
  ["periodReturns", stepPeriodReturns],
];

const countsSchema = z.object({
  orgsChecked: z.number(),
  accountsChecked: z.number(),
  assignmentsChecked: z.number(),
  subscriptionsChecked: z.number(),
  paymentsChecked: z.number(),
  payoutsChecked: z.number(),
  earningsPaymentsWithoutBookingTxn: z.number(),
});
const checkpointSchema = countsSchema.extend({
  nextStep: z.number().int().min(0).max(STEPS.length),
  stepName: z.string().optional(),
  cursor: z.string().optional(),
  calls: z.number().int().nonnegative(),
  executing: z.boolean().default(false),
  interruptions: z.number().int().nonnegative().default(0),
});
const jsonValueSchema: z.ZodType<Prisma.JsonValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(jsonValueSchema),
    z.record(z.string(), jsonValueSchema),
  ]),
);

const findingSchema = z.object({
  kind: z.enum(RECONCILE_FINDING_KINDS),
  organizationId: z.string().optional(),
  billingAccountId: z.string().optional(),
  billingSubscriptionId: z.string().optional(),
  invoiceId: z.string().optional(),
  paymentId: z.string().optional(),
  payoutId: z.string().optional(),
  programAssignmentId: z.string().optional(),
  expectedPaise: z.number(),
  actualPaise: z.number(),
  deltaPaise: z.number(),
  details: z.record(z.string(), jsonValueSchema).optional(),
});

async function loadReconciliationReport(opts: ReconcileScope) {
  let row = await prisma.ledgerReconciliationReport.findFirst({
    where: { scope: opts.scope },
    orderBy: { runAt: "desc" },
  });
  const prior = row ? checkpointSchema.safeParse(row.summary) : null;
  const priorComplete =
    row &&
    !isReconcileRunInProgress(row) &&
    z.object({ status: z.literal("COMPLETED") }).safeParse(row.summary).success;
  const resumable =
    prior?.success &&
    (prior.data.nextStep === STEPS.length ||
      prior.data.stepName === STEPS[prior.data.nextStep][0]);
  // An admin run restarts a failed audit instead of re-running the page that failed it.
  const restartFailed =
    !!opts.triggeredById &&
    !!row &&
    z.object({ status: z.literal("FAILED") }).safeParse(row.summary).success;
  const completedToday = !!(
    !opts.triggeredById &&
    row &&
    prior?.success &&
    priorComplete &&
    row.runAt.toISOString().slice(0, 10) ===
      new Date().toISOString().slice(0, 10)
  );
  if (
    !row ||
    !resumable ||
    restartFailed ||
    (priorComplete && !completedToday)
  ) {
    // Old reports have no cursor and cannot safely be resumed.
    if (row && isReconcileRunInProgress(row)) {
      await prisma.ledgerReconciliationReport.update({
        where: { id: row.id },
        data: {
          isBalanced: false,
          summary: {
            status: "FAILED",
            error: "Interrupted audit had no resumable checkpoint",
          },
        },
      });
    }
    row = await prisma.ledgerReconciliationReport.create({
      data: {
        scope: opts.scope,
        isBalanced: false,
        durationMs: 0,
        summary: {
          ...EMPTY_COUNTS,
          status: "RUNNING",
          nextStep: 0,
          stepName: STEPS[0][0],
          calls: 0,
          executing: false,
          interruptions: 0,
        },
        findings: [],
        triggeredById: opts.triggeredById ?? null,
      },
    });
  }
  return { row, completedToday };
}

async function runComparisonPage(
  page: StepCtx,
  step: number,
  reportId: string,
  findings: Finding[],
): Promise<void> {
  if (step === 0) {
    await stepWalletBalance(page);
    if (page.findings.length > 0) {
      for (const finding of page.findings) {
        const existing = findings.findIndex(
          (previous) =>
            previous.kind === "WALLET_BALANCE_DRIFT" &&
            previous.billingAccountId === finding.billingAccountId,
        );
        if (existing >= 0) findings[existing] = finding;
        else findings.push(finding);
      }
      await page.opts.onWalletDrift?.(reportId, page.findings);
      page.findings = [];
    }
    await releaseReconciledWalletFreezes(reportId, page.inSyncWallets ?? []);
  } else {
    await prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SET TRANSACTION READ ONLY`;
        await tx.$executeRaw`SET LOCAL statement_timeout = '6s'`;
        page.db = tx;
        await STEPS[step][1](page);
      },
      {
        isolationLevel: "RepeatableRead",
        maxWait: 1_000,
        timeout: COMPARISON_TIMEOUT_MS,
      },
    );
  }
}

function mergePageFindings(findings: Finding[], pageFindings: Finding[]): void {
  for (const finding of pageFindings) {
    const priorStale =
      finding.kind === "CLAWBACK_RECEIVABLE_STALE"
        ? findings.find((previous) => previous.kind === finding.kind)
        : undefined;
    if (priorStale) {
      priorStale.actualPaise += finding.actualPaise;
      priorStale.deltaPaise += finding.deltaPaise;
      const previousDetails = z
        .object({ payees: z.number(), sample: z.array(jsonValueSchema) })
        .parse(priorStale.details);
      const pageDetails = z
        .object({ payees: z.number(), sample: z.array(jsonValueSchema) })
        .parse(finding.details);
      priorStale.details = {
        ...priorStale.details,
        payees: previousDetails.payees + pageDetails.payees,
        sample: [...previousDetails.sample, ...pageDetails.sample].slice(0, 20),
      };
    } else findings.push(finding);
  }
}

async function runReconcileLedgersUnlocked(
  opts: ReconcileScope,
  signal: AbortSignal,
): Promise<ReconcileReport> {
  const invocationStartedAt = Date.now();
  const { row, completedToday } = await loadReconciliationReport(opts);
  const checkpoint = checkpointSchema.parse(row.summary);
  const ctx: StepCtx = {
    opts,
    now: row.runAt,
    findings: z.array(findingSchema).parse(row.findings),
    counts: countsSchema.parse(checkpoint),
    db: prisma,
  };
  let nextStep = checkpoint.nextStep;
  let cursor = checkpoint.cursor;
  const calls = checkpoint.calls + (completedToday ? 0 : 1);
  const interruptions =
    checkpoint.interruptions + (checkpoint.executing ? 1 : 0);
  let activeDurationMs = row.durationMs;
  let lastSavedAt = Date.now();
  const save = async (
    status: ReconcileRunStatus,
    executing = false,
    error?: string,
  ): Promise<ReconcileReport> => {
    const baseline = evaluateLedgerBaseline({
      findings: ctx.findings,
      entries: LEDGER_FINDINGS_BASELINE,
      knownKinds: RECONCILE_FINDING_KINDS,
      now: new Date(),
    });
    const summary = {
      ...ctx.counts,
      discrepanciesCount: ctx.findings.length,
      baselinedCount: baseline.baselinedCount,
      unbaselinedCount: baseline.unbaselinedCount,
      baselineExpiredCount: baseline.expiredEntryCount,
      baselineProblems: baseline.problems,
      status,
      nextStep,
      ...(nextStep < STEPS.length ? { stepName: STEPS[nextStep][0] } : {}),
      ...(cursor ? { cursor } : {}),
      calls,
      executing,
      interruptions,
      ...(error ? { error: error.slice(0, 1000) } : {}),
    };
    activeDurationMs += Date.now() - lastSavedAt;
    const report = await prisma.ledgerReconciliationReport.update({
      where: { id: row.id },
      data: {
        isBalanced: status === "COMPLETED" && baseline.ok,
        durationMs: activeDurationMs,
        summary,
        findings: ctx.findings,
      },
    });
    lastSavedAt = Date.now();
    return {
      id: report.id,
      runAt: report.runAt,
      scope: opts.scope,
      isBalanced: report.isBalanced,
      durationMs: report.durationMs,
      summary,
      findings: ctx.findings,
    };
  };
  if (completedToday) return { ...(await save("COMPLETED")), reused: true };
  if (nextStep === STEPS.length) return save("COMPLETED");
  try {
    do {
      await save("RUNNING", true);
      const page: StepCtx = {
        ...ctx,
        counts: { ...ctx.counts },
        findings: [],
        cursor,
        nextCursor: undefined,
      };
      await runComparisonPage(page, nextStep, row.id, ctx.findings);
      // A run that lost its lease saves nothing more: the report now belongs to the taker.
      signal.throwIfAborted();
      ctx.counts = page.counts;
      mergePageFindings(ctx.findings, page.findings);
      cursor = page.nextCursor;
      if (!cursor) nextStep++;
      if (nextStep === STEPS.length) return save("COMPLETED");
      await save("RUNNING");
    } while (
      Date.now() - invocationStartedAt < SLICE_START_BUDGET_MS &&
      !signal.aborted
    );
    signal.throwIfAborted();
    return save("RUNNING");
  } catch (error) {
    if (signal.aborted) throw error;
    try {
      await save(
        "FAILED",
        false,
        error instanceof Error ? error.message : String(error),
      );
    } catch (writeError) {
      console.error(
        "Could not persist failed ledger reconciliation",
        writeError,
      );
    }
    throw error;
  }
}

/** Advances a bounded audit slice; authenticated manual runs can refresh a completed verdict. */
export async function runReconcileLedgers(
  opts: ReconcileScope,
): Promise<ReconcileReport> {
  return withCronLock(
    "reconcile-ledgers",
    { failMode: "closed", ttlMs: LONG_JOB_TTL_MS },
    ({ signal }) => runReconcileLedgersUnlocked(opts, signal),
  );
}
