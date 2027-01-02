/**
 * Wallet top-up refunds: booking one gateway refund of a top-up, and walking an
 * org's confirmed top-ups newest first to return its remaining wallet balance
 * the way it came in.
 *
 * A top-up has no `Payment` row, so its refund lives on the journal alone:
 * `topup-refund:<gatewayRefundId>` (Dr WALLET / Cr gateway clearing), the same
 * key the refund webhook books, so whichever arrives second is a no-op.
 */

import { Prisma, type RefundStatus } from "@prisma/client";

import prisma, { type Tx } from "@/lib/prisma";
import { gatewayCashAccount } from "@/lib/payments/ledger/gateway-account";
import { postLedgerTxn } from "@/lib/payments/ledger/post";
import { withSerializableRetry } from "@/lib/db/serializable-retry";
import {
  createRazorpayRefund,
  listRazorpayRefunds,
} from "@/lib/payments/core/razorpay";
import {
  isDefinitiveRefundRefusal,
  RefundError,
} from "@/lib/payments/core/types";
import { reportSentryError } from "@/lib/observability/report";
import { TOPUP_REFUND_SHORTFALL_KEY_PREFIX } from "@/lib/labels/money-labels";
import { raiseTakenMoney } from "@/lib/payments/dispute-taken-twice";
import { BOOKING_FROZEN_DISPUTE_WHERE } from "@/lib/payments/dispute-status";
import { gatewayReceivableKey } from "@/lib/payments/ledger/gateway-receivable";
import {
  readWalletDebt,
  reopenedDisputeDebtKey,
} from "@/lib/payments/ledger/wallet-debt";
import { sumPaise } from "@/lib/payments/utils/money";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";
import {
  grantedWalletCreditPaise,
  keptFromCardRefundPaise,
} from "@/lib/payments/wallet-dispute";
import { formatCurrencyAmount } from "@/utils/formatting";

/**
 * Books one SUCCEEDED gateway refund of a top-up, up to what a lost dispute has
 * left of it; the rest was paid twice and is owed back by the gateway. The wallet
 * floor wins: only what the cache still holds is clawed back, the rest books as
 * ORG_RECEIVABLE. What the top-up had paid of a lost dispute is that dispute's debt again.
 */
export async function bookTopUpRefund(
  tx: Tx,
  params: {
    topUp: {
      billingAccountId: string;
      amountPaise: number;
      clientIdempotencyKey: string;
    };
    refundId: string;
    amountPaise: number;
  },
): Promise<{ booked: boolean; clawbackPaise: number; shortfallPaise: number }> {
  const { topUp, refundId } = params;
  const nothingBooked = { booked: false, clawbackPaise: 0, shortfallPaise: 0 };
  // What is left of the top-up changes with each refund, so a replay is told by its keys, never by its amount.
  const prior = await tx.ledgerTransaction.findFirst({
    where: {
      idempotencyKey: {
        in: [`topup-refund:${refundId}`, gatewayReceivableKey(refundId)],
      },
    },
    select: { id: true },
  });
  if (prior) return nothingBooked;
  const { id: topUpId, returnedPaise } = await tx.walletTopUp.findUniqueOrThrow(
    {
      where: { clientIdempotencyKey: topUp.clientIdempotencyKey },
      select: { id: true, returnedPaise: true },
    },
  );
  const refundAmt = Math.min(
    params.amountPaise,
    topUp.amountPaise - returnedPaise,
  );
  const twicePaise =
    Math.min(params.amountPaise, topUp.amountPaise) - refundAmt;
  if (twicePaise > 0) {
    const twice = formatCurrencyAmount(twicePaise, SETTLEMENT_CURRENCY);
    await raiseTakenMoney(
      tx,
      refundId,
      twicePaise,
      `${twice} of gateway refund ${refundId} went out after the bank had already taken this wallet top-up back, so the organisation has that ${twice} twice. Ask Razorpay to return it, with proof of the refund and of the dispute.`,
      { walletTopUpId: topUpId, refundId, takenTwicePaise: twicePaise },
    );
  }
  if (refundAmt <= 0) return nothingBooked;
  const returned = await tx.walletTopUp.updateMany({
    where: { id: topUpId, returnedPaise },
    data: { returnedPaise: returnedPaise + refundAmt },
  });
  if (returned.count !== 1) {
    throw new Error(`Top-up ${topUpId} moved while refund ${refundId} booked`);
  }
  const account = await tx.billingAccount.findUniqueOrThrow({
    where: { id: topUp.billingAccountId },
    select: { walletBalancePaise: true, ownerOrgId: true },
  });
  // Keyed on the gateway refund id: Razorpay allows several partial refunds per payment.
  const posted = await postLedgerTxn(tx, {
    idempotencyKey: `topup-refund:${refundId}`,
    kind: "TOPUP_REFUND",
    description: `Refund for top-up ${topUp.clientIdempotencyKey} (gateway refund ${refundId})`,
    postings: [
      {
        account: { kind: "WALLET", organizationId: account.ownerOrgId },
        direction: "DEBIT",
        amountPaise: refundAmt,
      },
      {
        account: gatewayCashAccount(),
        direction: "CREDIT",
        amountPaise: refundAmt,
      },
    ],
  });
  if (!posted.created) return nothingBooked;
  const desiredClawbackPaise = Math.min(
    Math.max(Number(account.walletBalancePaise ?? 0), 0),
    refundAmt,
  );
  // Conditional decrement: a balance that moved below the snapshot books as shortfall.
  let clawbackPaise = desiredClawbackPaise;
  if (desiredClawbackPaise > 0) {
    const decremented = await tx.billingAccount.updateMany({
      where: {
        id: topUp.billingAccountId,
        walletBalancePaise: { gte: desiredClawbackPaise },
      },
      data: { walletBalancePaise: { decrement: desiredClawbackPaise } },
    });
    if (decremented.count === 0) clawbackPaise = 0;
  }
  const shortfallPaise = refundAmt - clawbackPaise;
  const { repaidBy } =
    shortfallPaise > 0
      ? await readWalletDebt(tx, account.ownerOrgId)
      : { repaidBy: new Map<string, number>() };
  const reopenedPaise = Math.min(
    shortfallPaise,
    repaidBy.get(topUp.clientIdempotencyKey) ?? 0,
  );
  for (const [idempotencyKey, paise] of [
    [
      `${TOPUP_REFUND_SHORTFALL_KEY_PREFIX}${refundId}`,
      shortfallPaise - reopenedPaise,
    ],
    [
      reopenedDisputeDebtKey(topUp.clientIdempotencyKey, refundId),
      reopenedPaise,
    ],
  ] as const) {
    if (paise <= 0) continue;
    await postLedgerTxn(tx, {
      idempotencyKey,
      kind: "TOPUP_REFUND",
      description:
        "Top-up refunded after the credited funds were spent — unrecovered portion receivable from the org",
      postings: [
        {
          account: {
            kind: "ORG_RECEIVABLE",
            organizationId: account.ownerOrgId,
          },
          direction: "DEBIT",
          amountPaise: paise,
        },
        {
          account: { kind: "WALLET", organizationId: account.ownerOrgId },
          direction: "CREDIT",
          amountPaise: paise,
        },
      ],
    });
  }
  return { booked: true, clawbackPaise, shortfallPaise };
}

/** The refund-remaining door's dedupe key for one top-up. */
export const walletRefundKey = (billingAccountId: string, topUpId: string) =>
  `wallet-refund:${billingAccountId}:${topUpId}`;

export interface WalletRefundLine {
  topUpId: string;
  gatewayPaymentId: string;
  refundId: string;
  amountPaise: number;
  status: RefundStatus;
  /** True when this run found the refund already at the gateway under its dedupe key. */
  reused: boolean;
}

export interface RefundRemainingResult {
  startingBalancePaise: number;
  /** Operator-granted credit this door never returns; it stays in the wallet. */
  grantedCreditPaise: number;
  /** Cached balance after every SUCCEEDED refund this run booked. */
  balanceAfterPaise: number;
  /** Refunds still PENDING at the gateway; the refund webhook books them. */
  pendingPaise: number;
  /**
   * What this run newly sent to the gateway, settled or not. A refund whose answer was lost counts, because it may
   * have gone out; one an earlier run or another door sent never does.
   */
  committedPaise: number;
  /** The part of `committedPaise` the gateway has not reported settled. */
  committedPendingPaise: number;
  refunds: WalletRefundLine[];
  /** The top-up whose gateway call failed and stopped the walk, if any. */
  stoppedOn: { topUpId: string; code: string } | null;
}

async function bookIfSucceeded(
  line: WalletRefundLine,
  topUp: {
    billingAccountId: string;
    amountPaise: number;
    clientIdempotencyKey: string;
  },
): Promise<void> {
  if (line.status !== "SUCCEEDED") return;
  await withSerializableRetry(() =>
    prisma.$transaction(
      (tx) =>
        bookTopUpRefund(tx, {
          topUp,
          refundId: line.refundId,
          amountPaise: line.amountPaise,
        }),
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    ),
  );
}

/**
 * The cached balance, the granted credit within it and what of it no refund may send back, read in one Repeatable Read
 * snapshot, so an operator adjustment committing meanwhile moves every figure or none.
 */
async function spendableSnapshot(billingAccountId: string): Promise<{
  balancePaise: number;
  grantedCreditPaise: number;
  keptPaise: number;
}> {
  return prisma.$transaction(
    async (tx) => {
      const acct = await tx.billingAccount.findUniqueOrThrow({
        where: { id: billingAccountId },
        select: { walletBalancePaise: true, ownerOrgId: true },
      });
      const balancePaise = Number(acct.walletBalancePaise ?? 0);
      const grantedCreditPaise = await grantedWalletCreditPaise(
        tx,
        acct.ownerOrgId,
      );
      return {
        balancePaise,
        grantedCreditPaise,
        keptPaise: await keptFromCardRefundPaise(
          tx,
          acct.ownerOrgId,
          balancePaise,
          grantedCreditPaise,
        ),
      };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}

async function cachedBalance(billingAccountId: string): Promise<number> {
  const acct = await prisma.billingAccount.findUniqueOrThrow({
    where: { id: billingAccountId },
    select: { walletBalancePaise: true },
  });
  return Number(acct.walletBalancePaise ?? 0);
}

type RefundableTopUp = {
  id: string;
  billingAccountId: string;
  amountPaise: number;
  clientIdempotencyKey: string;
  gatewayPaymentId: string;
};
type GatewayRefund = Awaited<ReturnType<typeof listRazorpayRefunds>>[number];
type ListedTopUp = {
  topUp: RefundableTopUp;
  /** What lost disputes took of it. */
  lostPaise: number;
  existing: GatewayRefund[];
  /** This door's refund for the top-up, found by its dedupe key. */
  prior: GatewayRefund | undefined;
};

const sumAmounts = (rows: GatewayRefund[]) =>
  rows.reduce((sum, r) => sum + r.amount, 0);

/** Where the walk stopped; gateway calls report their own RefundError, anything else reports here, once per run. */
function stoppedAt(
  topUp: RefundableTopUp,
  error: unknown,
): NonNullable<RefundRemainingResult["stoppedOn"]> {
  if (error instanceof RefundError) {
    return { topUpId: topUp.id, code: error.code };
  }
  reportSentryError(error, {
    subsystem: "payments",
    op: "wallet-refund-remaining",
    extra: { billingAccountId: topUp.billingAccountId, topUpId: topUp.id },
  });
  return { topUpId: topUp.id, code: "REFUND_STEP_FAILED" };
}

const lineOf = (
  topUp: RefundableTopUp,
  refund: GatewayRefund,
  reused: boolean,
): WalletRefundLine => ({
  topUpId: topUp.id,
  gatewayPaymentId: topUp.gatewayPaymentId,
  refundId: refund.refundId,
  amountPaise: refund.amount,
  status: refund.status,
  reused,
});

/** What a new refund of the top-up would send: `min(available, top-up refundable)`, zero or less when nothing is left. */
function sendablePaise(
  { topUp, existing, lostPaise }: ListedTopUp,
  availablePaise: number,
): number {
  const refundedPaise = sumAmounts(
    existing.filter((r) => r.status === "SUCCEEDED" || r.status === "PENDING"),
  );
  return Math.min(
    availablePaise,
    topUp.amountPaise - lostPaise - refundedPaise,
  );
}

/** Issues one new refund of `amountPaise`. */
async function issueTopUpRefund(
  topUp: RefundableTopUp,
  amountPaise: number,
  reason: string,
  options: { keySuffix?: string; failureReportedByCaller?: boolean } = {},
): Promise<WalletRefundLine> {
  const created = await createRazorpayRefund({
    paymentIntentId: topUp.gatewayPaymentId,
    amount: amountPaise,
    reason,
    metadata: {
      walletRefundKey: walletRefundKey(topUp.billingAccountId, topUp.id),
    },
    // Razorpay keys allow no colons; the top-up id alone fixes the account.
    idempotencyKey: `wallet-refund_${topUp.id}${options.keySuffix ?? ""}`,
    failureReportedByCaller: options.failureReportedByCaller,
  });
  return lineOf(topUp, created, false);
}

/**
 * Sends back to the card whatever the gateway has not refunded of a late
 * capture; with no `reason`, only reads. The gateway's own list is read first,
 * so a refund whose answer was lost is never repeated, and one it failed is sent
 * again under a key of its own. Books nothing: `refunds` are the succeeded ones.
 */
export async function returnLateCapture(
  topUp: RefundableTopUp,
  reason: string | null,
): Promise<{
  returned: boolean;
  /** The gateway holds a refund it has not finished either way. */
  pending: boolean;
  refunds: WalletRefundLine[];
}> {
  // Retried every 15 minutes: the sweep's run result is the one report.
  const existing = await listRazorpayRefunds(topUp.gatewayPaymentId, 100, 0, {
    failureReportedByCaller: true,
  });
  const lines = existing.map((r) => lineOf(topUp, r, true));
  if (reason !== null) {
    const failedCount = existing.filter(
      (r) => r.status !== "SUCCEEDED" && r.status !== "PENDING",
    ).length;
    const amountPaise = sendablePaise(
      // A capture never credited is no top-up yet, so no dispute on it has settled.
      { topUp, existing, lostPaise: 0, prior: undefined },
      topUp.amountPaise,
    );
    if (amountPaise > 0) {
      lines.push(
        await issueTopUpRefund(topUp, amountPaise, reason, {
          keySuffix: failedCount > 0 ? `_${failedCount}` : "",
          // Retried every 15 minutes: the sweep's run result is the one report.
          failureReportedByCaller: true,
        }),
      );
    }
  }
  const refunds = lines.filter((l) => l.status === "SUCCEEDED");
  const returnedPaise = refunds.reduce((sum, l) => sum + l.amountPaise, 0);
  return {
    returned: returnedPaise >= topUp.amountPaise,
    pending: lines.some((l) => l.status === "PENDING"),
    refunds,
  };
}

type Stop = NonNullable<RefundRemainingResult["stoppedOn"]>;
type WalkState = {
  billingAccountId: string;
  reason: string;
  /** Held back from every refund so only top-up money leaves; re-read before each one. */
  grantedCreditPaise: number;
  /** Gateway refunds still in flight; each debits the wallet when it lands. */
  pendingPaise: number;
  committedPaise: number;
  committedPendingPaise: number;
  refunds: WalletRefundLine[];
};

/** Razorpay's answers that a refund under this key came from another request, which counts it. */
const SENT_BY_ANOTHER_REQUEST: ReadonlySet<string> = new Set([
  "REFUND_IN_FLIGHT",
  "REFUND_IDEMPOTENCY_KEY_REUSED",
]);

/** Whether the failed call may still have sent this run's own refund. */
const mayHaveSent = (error: unknown) =>
  !isDefinitiveRefundRefusal(error) &&
  !(error instanceof RefundError && SENT_BY_ANOTHER_REQUEST.has(error.code));

/** Counts a refund this run sent, before it is booked: a booking that fails does not bring the money back. */
function commit(state: WalkState, amountPaise: number, pending: boolean) {
  state.committedPaise += amountPaise;
  if (pending) state.committedPendingPaise += amountPaise;
}

/** Every top-up's gateway refunds, read before anything is sized. */
async function listTopUpRefunds(
  topUps: { topUp: RefundableTopUp; lostPaise: number }[],
): Promise<{ listed: ListedTopUp[]; stoppedOn: Stop | null }> {
  const listed: ListedTopUp[] = [];
  for (const { topUp, lostPaise } of topUps) {
    try {
      const existing = await listRazorpayRefunds(topUp.gatewayPaymentId, 100);
      const key = walletRefundKey(topUp.billingAccountId, topUp.id);
      const prior = existing.find((r) => r.metadata?.walletRefundKey === key);
      listed.push({ topUp, existing, lostPaise, prior });
    } catch (error) {
      return { listed, stoppedOn: stoppedAt(topUp, error) };
    }
  }
  return { listed, stoppedOn: null };
}

/** Books this door's earlier refunds, found by their dedupe keys. */
async function bookPriorRefunds(
  listed: ListedTopUp[],
  state: WalkState,
): Promise<Stop | null> {
  for (const l of listed) {
    if (!l.prior) continue;
    const line = lineOf(l.topUp, l.prior, true);
    try {
      await bookIfSucceeded(line, l.topUp);
    } catch (error) {
      return stoppedAt(l.topUp, error);
    }
    state.refunds.push(line);
  }
  return null;
}

/** Issues new refunds newest first while the balance net of in-flight refunds lasts. */
async function issueNewRefunds(
  listed: ListedTopUp[],
  state: WalkState,
): Promise<Stop | null> {
  for (const l of listed) {
    if (l.prior) continue;
    const snapshot = await spendableSnapshot(state.billingAccountId);
    state.grantedCreditPaise = snapshot.grantedCreditPaise;
    const availablePaise =
      snapshot.balancePaise - snapshot.keptPaise - state.pendingPaise;
    if (availablePaise <= 0) break;
    const amountPaise = sendablePaise(l, availablePaise);
    if (amountPaise <= 0) continue;
    let line: WalletRefundLine;
    try {
      line = await issueTopUpRefund(l.topUp, amountPaise, state.reason);
    } catch (error) {
      if (mayHaveSent(error)) commit(state, amountPaise, true);
      return stoppedAt(l.topUp, error);
    }
    const pending = line.status === "PENDING";
    if (pending || line.status === "SUCCEEDED") {
      commit(state, line.amountPaise, pending);
    }
    try {
      await bookIfSucceeded(line, l.topUp);
    } catch (error) {
      return stoppedAt(l.topUp, error);
    }
    if (pending) state.pendingPaise += line.amountPaise;
    state.refunds.push(line);
  }
  return null;
}

/**
 * Refunds `min(available, top-up refundable)` against each CONFIRMED top-up,
 * newest first, until the balance less operator-granted credit is spoken for. Every top-up's gateway
 * refunds are read before any money moves, so a refund still in flight on any
 * of them reserves its share of the balance. A refund already carrying a
 * top-up's dedupe key is reused, never repeated; the walk stops at the first
 * failure. Callers freeze wallet spend around it.
 */
export async function refundRemainingWalletBalance(params: {
  billingAccountId: string;
  reason: string;
}): Promise<RefundRemainingResult> {
  const { billingAccountId } = params;
  const { balancePaise: startingBalancePaise, grantedCreditPaise } =
    await spendableSnapshot(billingAccountId);
  const rows = await prisma.walletTopUp.findMany({
    where: {
      billingAccountId,
      status: "CONFIRMED",
      gatewayPaymentId: { not: null },
      // What the bank may still take of it is not known.
      disputes: { none: BOOKING_FROZEN_DISPUTE_WHERE },
    },
    orderBy: [{ confirmedAt: "desc" }, { createdAt: "desc" }],
    select: {
      id: true,
      billingAccountId: true,
      amountPaise: true,
      clientIdempotencyKey: true,
      gatewayPaymentId: true,
      disputes: { select: { deductedAmountPaise: true } },
    },
  });
  const topUps = rows.flatMap(({ disputes, gatewayPaymentId, ...t }) =>
    gatewayPaymentId
      ? [
          {
            topUp: { ...t, gatewayPaymentId },
            lostPaise: disputes.reduce(
              (sum, d) => sum + sumPaise(d.deductedAmountPaise),
              0,
            ),
          },
        ]
      : [],
  );

  const state: WalkState = {
    billingAccountId,
    reason: params.reason,
    grantedCreditPaise,
    pendingPaise: 0,
    committedPaise: 0,
    committedPendingPaise: 0,
    refunds: [],
  };
  const { listed, stoppedOn: listStop } = await listTopUpRefunds(topUps);
  let stoppedOn = listStop;
  if (!stoppedOn) {
    state.pendingPaise = sumAmounts(
      listed.flatMap((l) => l.existing.filter((r) => r.status === "PENDING")),
    );
    stoppedOn =
      (await bookPriorRefunds(listed, state)) ??
      (await issueNewRefunds(listed, state));
  }
  return {
    startingBalancePaise,
    grantedCreditPaise: state.grantedCreditPaise,
    balanceAfterPaise: await cachedBalance(billingAccountId),
    pendingPaise: state.pendingPaise,
    committedPaise: state.committedPaise,
    committedPendingPaise: state.committedPendingPaise,
    refunds: state.refunds,
    stoppedOn,
  };
}
