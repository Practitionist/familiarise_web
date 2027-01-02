/**
 * Takes back what the reversal of a sale costs the expert and the host organisation: their earnings, the tax withheld
 * on them, and a debt where a payout already left.
 */
import type { Prisma } from "@prisma/client";

import type { Tx } from "@/lib/prisma";
import { recordSystemEventSafe } from "@/lib/enterprise/system-events";
import {
  applyCappedEarningReversal,
  applyCappedOrgEarningReversal,
  type EarningReversalSource,
} from "@/lib/payments/payouts/earning-reversal-cas";
import { EXPERT_SEND_SELECT } from "@/lib/payments/payouts/unsent-payout";
import {
  postKeptPay,
  postTakenAfterFailure,
  readKeptPay,
  type ReversibleShare,
  sentAtOf,
  sessionPartsOf,
  type SessionMiss,
  splitReversal,
} from "@/lib/payments/payouts/kept-pay";
import {
  accumulatePaidExpertClawback,
  applyPaidExpertClawbacks,
  type PendingExpertClawback,
} from "@/lib/payments/payouts/paid-expert-clawback";
import {
  recordTakenSessionPay,
  sharesGivenBackApart,
  type TakenSessionPay,
} from "@/lib/payments/payouts/session-pay";
import { memberLossOf } from "@/lib/payments/billing/member-loss";
import type { SaleByValue } from "@/lib/payments/billing/plan-payers-read";
import { recordTdsReversal } from "@/lib/payments/tax/tds-service";
import { prorate } from "@/lib/payments/utils/money";
import { clawBackCompletedOrgPayout } from "./reversal-engine";

/** A payment's earnings, with the payouts a reversal may have to claw back from. */
export const PAYMENT_SHARES_INCLUDE = {
  earnings: {
    include: {
      payout: {
        select: {
          ...EXPERT_SEND_SELECT,
          amountPaise: true,
          tdsAmountPaise: true,
          clawbackInitiatedAt: true,
        },
      },
    },
  },
  organizationEarnings: { include: { orgPayout: true } },
} satisfies Prisma.PaymentInclude;

type SharedPayment = Pick<
  Prisma.Result<
    Tx["payment"],
    { include: typeof PAYMENT_SHARES_INCLUDE },
    "findUniqueOrThrow"
  >,
  | "id"
  | "amountPaise"
  | "organizationId"
  | "taxAmountPaise"
  | "earnings"
  | "organizationEarnings"
>;

/** What takes the shares back, as the reversal rows, the tax and the clawback journals name it. */
type ShareReversalBy = {
  source: EarningReversalSource;
  /** The Refund row behind it, if any. */
  refundId?: string;
  /** Names the clawback journals, and what the platform bears of the shares. */
  key: string;
  amountPaise: number;
  reason: string;
  initiatedByUserId?: string | null;
  /** The one session it pays for: when a platform problem voided it, pay already sent for it stays with its payee. */
  miss?: SessionMiss | null;
  /** The approved sentence a debt's notice carries instead of its generic body. */
  debtMessage?: (debtPaise: number, rail: "EXPERT" | "ORG") => string;
  /** How a plan with extra sessions is measured; absent when the payment is the whole sale. */
  byValue?: SaleByValue | null;
};

/** The payouts marked failed that last carried any of these shares, by id, with when they were sent. */
async function failedPayoutsOf(
  tx: Tx,
  payment: {
    earnings: readonly { releasedFromPayoutId: string | null }[];
    organizationEarnings: readonly { releasedFromPayoutId: string | null }[];
  },
): Promise<Map<string, { id: string; sentAt: Date }>> {
  const read = {
    select: { id: true, sendStartedAt: true, createdAt: true },
  } as const;
  const failedIn = (
    rows: readonly { releasedFromPayoutId: string | null }[],
  ) => ({
    id: { in: rows.flatMap((r) => r.releasedFromPayoutId ?? []) },
    status: "FAILED" as const,
  });
  const expert = failedIn(payment.earnings);
  const org = failedIn(payment.organizationEarnings);
  const payouts = [
    ...(expert.id.in.length > 0
      ? await tx.expertPayout.findMany({ where: expert, ...read })
      : []),
    ...(org.id.in.length > 0
      ? await tx.organizationPayout.findMany({ where: org, ...read })
      : []),
  ];
  return new Map(
    payouts.map((p) => [
      p.id,
      { id: p.id, sentAt: p.sendStartedAt ?? p.createdAt },
    ]),
  );
}

type Splits = Awaited<ReturnType<typeof splitShares>>;

/** A part a platform ruling would have left with its payee, before the reversal says what came off which share. */
type SparedPart = Omit<TakenSessionPay, "ownPaise" | "taxPaise"> & {
  /** The bank had not answered on its payout yet, so no tax of it was recorded. */
  onItsWay: boolean;
};

/** Records what a corrected ruling would give back of what this reversal just took. */
export async function recordSpared(
  tx: Tx,
  paymentId: string,
  name: string,
  spared: readonly SparedPart[],
  applied: { expert: Map<string, number>; org: Map<string, number> },
  /** The tax given back with each share's part, by share. */
  taxBack: ReadonlyMap<string, number>,
): Promise<void> {
  await recordTakenSessionPay(tx, {
    paymentId,
    name,
    parts: spared.map(({ onItsWay, ...part }) => {
      const taken = part.rail === "EXPERT" ? applied.expert : applied.org;
      return {
        ...part,
        ownPaise: Math.min(part.paise, taken.get(part.shareId) ?? 0),
        taxPaise:
          onItsWay && part.rail === "ORG"
            ? null
            : (taxBack.get(part.shareId) ?? 0),
      };
    }),
  });
}

/**
 * Books each part taken from a share a failed payout had carried in its own journal, and drops it from `applied`, so
 * the refund's journal leaves it on the platform's fee.
 */
export async function bookTakenAfterFailure(
  tx: Tx,
  payment: {
    id: string;
    earnings: readonly { id: string; expertProfileId: string }[];
    organizationEarnings: readonly { id: string; organizationId: string }[];
  },
  name: string,
  failed: Splits["failed"],
  applied: { expert: Map<string, number>; org: Map<string, number> },
): Promise<void> {
  if (failed.size === 0) return;
  const shares = [
    ...payment.earnings.map((e) => ({
      id: e.id,
      of: applied.expert,
      payee: {
        kind: "EXPERT_PAYABLE" as const,
        expertProfileId: e.expertProfileId,
      },
    })),
    ...payment.organizationEarnings.map((o) => ({
      id: o.id,
      of: applied.org,
      payee: { kind: "ORG_PAYABLE" as const, organizationId: o.organizationId },
    })),
  ];
  for (const { id, of, payee } of shares) {
    const payoutId = failed.get(id);
    const paise = of.get(id) ?? 0;
    if (!payoutId || paise <= 0) continue;
    await postTakenAfterFailure(
      tx,
      { paymentId: payment.id, name, shareId: id, paise },
      payee,
      payoutId,
    );
    of.delete(id);
  }
}

/**
 * What each expert and organisation share gives back of a reversal; the part the platform bears instead is journalled
 * here. Both writers of a refund on the shares, cash and credit, split through it.
 */
export async function splitShares(
  tx: Tx,
  payment: {
    id: string;
    earnings: readonly (Omit<ReversibleShare, "payee" | "sentAt"> & {
      expertProfileId: string;
      releasedFromPayoutId: string | null;
      payoutId: string | null;
      payout: Parameters<typeof sentAtOf>[1];
    })[];
    organizationEarnings: readonly {
      id: string;
      organizationId: string;
      status: string;
      holdUntilAt: Date | null;
      orgSharePaise: number;
      refundedAmountPaise: number;
      orgPayoutId: string | null;
      releasedFromPayoutId: string | null;
      orgPayout: Parameters<typeof sentAtOf>[1];
    }[];
  },
  by: {
    /** What a group of rows still owes of the reversal, before what the platform already bears. */
    targetOf: (rows: readonly ReversibleShare[]) => number;
    /** Names what the platform bears: the Refund row's id, or a goodwill cover. */
    name: string;
    miss?: SessionMiss | null;
  },
): Promise<{
  expert: Map<string, number>;
  org: Map<string, number>;
  /** The failed payout that last carried each share, for a refund of one session. */
  failed: Map<string, string>;
  /** What of this a platform ruling would have left with its payees. */
  spared: SparedPart[];
}> {
  // Only a share that went into a payout can have been kept.
  const paidOut =
    payment.earnings.some((e) => e.payoutId) ||
    payment.organizationEarnings.some((o) => o.orgPayoutId);
  const kept = paidOut ? await readKeptPay(tx, [payment.id]) : [];
  const miss = by.miss ?? null;
  const givenBack =
    miss && paidOut
      ? await sharesGivenBackApart(tx, [payment.id], miss.names)
      : new Map<string, number>();
  const payouts = miss ? await failedPayoutsOf(tx, payment) : new Map();
  const own =
    miss && (kept.length > 0 || payouts.size > 0)
      ? await sessionPartsOf(tx, payment.id, miss.names)
      : new Map<string, number>();
  const failed = new Map<string, string>();
  const split = (rows: readonly ReversibleShare[]) =>
    splitReversal(rows, by.targetOf, miss, kept, own, givenBack);
  const failedPayout = (row: {
    id: string;
    releasedFromPayoutId: string | null;
  }) => {
    const payout = payouts.get(row.releasedFromPayoutId ?? "") ?? null;
    if (payout) failed.set(row.id, payout.id);
    return payout;
  };
  const expert = split(
    payment.earnings.map((e) => ({
      ...e,
      payee: e.expertProfileId,
      sentAt: sentAtOf(e.status, e.payout),
      failedPayout: failedPayout(e),
    })),
  );
  const org = split(
    payment.organizationEarnings.map((o) => ({
      id: o.id,
      status: o.status,
      holdUntilAt: o.holdUntilAt,
      cycleOrdinal: null,
      payee: o.organizationId,
      expertSharePaise: o.orgSharePaise,
      refundedSharePaise: o.refundedAmountPaise,
      sentAt: sentAtOf(o.status, o.orgPayout),
      failedPayout: failedPayout(o),
    })),
  );
  for (const [shareId, paise] of [...expert.keep, ...org.keep]) {
    await postKeptPay(tx, {
      paymentId: payment.id,
      name: by.name,
      shareId,
      paise,
    });
  }
  const spared = [
    ...payment.earnings.map((e) => ({
      rail: "EXPERT" as const,
      payeeId: e.expertProfileId,
      shareId: e.id,
      payoutId: e.payoutId,
      status: e.status,
      paise: expert.spared.get(e.id) ?? 0,
    })),
    ...payment.organizationEarnings.map((o) => ({
      rail: "ORG" as const,
      payeeId: o.organizationId,
      shareId: o.id,
      payoutId: o.orgPayoutId,
      status: o.status,
      paise: org.spared.get(o.id) ?? 0,
    })),
  ].flatMap(({ status, payoutId, ...part }) =>
    payoutId && part.paise > 0
      ? [{ ...part, payoutId, onItsWay: status === "BATCHED" }]
      : [],
  );
  // Pay another payout had carried is not what the failed one's late confirmation would settle.
  for (const e of payment.earnings) {
    if (spared.some((p) => p.payeeId === e.expertProfileId))
      failed.delete(e.id);
  }
  for (const o of payment.organizationEarnings) {
    if (spared.some((p) => p.payeeId === o.organizationId)) failed.delete(o.id);
  }
  return { expert: expert.take, org: org.take, failed, spared };
}

/** How much of the whole sale is reversed once the booking's payment gave back `reversedPaise`, members' lost payments included. */
async function saleReversed(
  tx: Tx,
  payment: SharedPayment,
  reversedPaise: number,
  byValue: SaleByValue | null,
): Promise<{ salePaise: number; salesReversed: number }> {
  const own = {
    salePaise: byValue?.salePaise ?? payment.amountPaise,
    salesReversed: byValue?.valueOf(reversedPaise) ?? reversedPaise,
  };
  const loss = await memberLossOf(
    tx,
    payment,
    byValue && {
      salePaise: byValue.salePaise,
      taxPaise: byValue.taxBesideMembers(payment.taxAmountPaise ?? 0),
    },
  );
  if (!loss) return own;
  const ownPart =
    own.salePaise > 0
      ? prorate(loss.salePaise, own.salesReversed, own.salePaise)
      : 0;
  return {
    salePaise: loss.salePaise,
    salesReversed: Math.min(loss.salePaise, ownPart + loss.lostPaise),
  };
}

/**
 * Brings every share of the payment to its floored part of a sale reversed up to `reversedPaise` in all, less what it
 * already gave back or the platform already bears for it, so split reversals round as one. A plan with extra sessions
 * others paid for is measured by its sessions (`saleByValue`). What the bank took from a member beside the booking is
 * reversed too, whichever door runs.
 */
export async function reverseShares(
  tx: Tx,
  payment: SharedPayment,
  reversedPaise: number,
  by: ShareReversalBy,
) {
  const { salePaise, salesReversed } = await saleReversed(
    tx,
    payment,
    reversedPaise,
    by.byValue ?? null,
  );
  const shareReversal = (total: number, reversed: number): number =>
    Math.max(0, prorate(total, salesReversed, salePaise) - reversed);

  // -----------------------------------------------------------------------
  // Step 6: ExpertEarnings reversal.
  // -----------------------------------------------------------------------
  // A mentorship's rows are one tranche per cycle, a class seat's one per session, and the refund
  // is the UNDELIVERED sessions, so the clawback (one proportion of the
  // summed share) is consumed newest-tranche-first rather than pro rata per
  // row. Rows with no ordinal keep the per-row proportion; the ledger
  // debits in Step 9 read what each row actually absorbed.
  const takes = await splitShares(tx, payment, {
    targetOf: (group) =>
      shareReversal(
        group.reduce((s, e) => s + e.expertSharePaise, 0),
        group.reduce((s, e) => s + e.refundedSharePaise, 0),
      ),
    name: by.key,
    miss: by.miss,
  });

  const taken = await takeShares(tx, payment, takes, by);
  const applied = {
    expert: taken.appliedByEarning,
    org: taken.appliedByOrgEarning,
  };
  await recordSpared(
    tx,
    payment.id,
    by.key,
    takes.spared,
    applied,
    taken.taxBack,
  );
  await bookTakenAfterFailure(tx, payment, by.key, takes.failed, applied);
  return taken;
}

/** Writes what each share gives back: the rows, the tax a payout withheld on them, and a debt where one already left. */
export async function takeShares(
  tx: Tx,
  payment: SharedPayment,
  takes: {
    expert: ReadonlyMap<string, number>;
    org: ReadonlyMap<string, number>;
  },
  by: ShareReversalBy,
) {
  let expertEarningsReversed = 0;
  /** The tax given back with each share, by id. */
  const taxBack = new Map<string, number>();
  // What each row ACTUALLY absorbed, by earning id (absent = 0). Step 9's
  // debits and the TDS filing read this, never `reversalOf(row)`: booking the
  // request is the EARNINGS_LEDGER_DRIFT that reconcile-ledgers raises.
  const appliedByEarning = new Map<string, number>();
  let clawbackInitiated = false;
  const expertClawbacks = new Map<string, PendingExpertClawback>();
  for (const earnings of payment.earnings) {
    const shareReversal = takes.expert.get(earnings.id) ?? 0;
    if (shareReversal <= 0) continue;
    // Capped at the share, so a second reversal never takes it past the whole; the cap and the
    // status predicate live in the writer's WHERE, which also asserts the transition.
    const reversal = await applyCappedEarningReversal(
      tx,
      earnings,
      shareReversal,
      by.source,
    );
    appliedByEarning.set(earnings.id, reversal.reversedPaise);
    if (reversal.lostRace) {
      // Someone else owns this row's reversal now (or we only got the residual
      // after a re-read). Report it — and do NOT count the row as reversed by
      // this cascade unless this call actually moved paise.
      console.warn(
        `Earnings ${earnings.id}: refund cascade CAS lost, ` +
          `${reversal.reversedPaise} paise applied of ${shareReversal} ` +
          `(${reversal.refundedSharePaise}/${earnings.expertSharePaise}).`,
      );
    }
    if (reversal.reversedPaise > 0) expertEarningsReversed++;

    // A share already paid out gives back the tax its payout withheld on it, so the quarterly return nets out.
    const tdsBack =
      earnings.payoutId && reversal.reversedPaise > 0
        ? await recordTdsReversal(tx, {
            payoutId: earnings.payoutId,
            expertProfileId: earnings.expertProfileId,
            earning: {
              id: earnings.id,
              reversedSharePaise: reversal.reversedPaise,
            },
            refundId: by.refundId,
          })
        : null;

    if (tdsBack) taxBack.set(earnings.id, tdsBack.reversedPaise);

    // Decided from the earning and its payout alone: whoever funded the
    // payment, a share already paid out is owed back by the expert.
    accumulatePaidExpertClawback(
      expertClawbacks,
      earnings,
      reversal.reversedPaise,
      tdsBack?.reversedPaise ?? 0,
    );
  }

  if (
    await applyPaidExpertClawbacks(tx, expertClawbacks, {
      refundId: by.key,
      reason: by.reason,
      message: by.debtMessage,
      onApplied: async (expertPayoutId, claw) => {
        await recordSystemEventSafe({
          db: tx,
          organizationId: null,
          category: "PAYOUT",
          severity: "WARN",
          message: `Expert payout clawback initiated: ${claw.netAmountPaise} paise from payout ${expertPayoutId}`,
          context: {
            paymentId: payment.id,
            refundId: by.key,
            expertPayoutId,
            expertProfileId: claw.expertProfileId,
            clawbackPaise: claw.netAmountPaise,
          },
        });
      },
    })
  ) {
    clawbackInitiated = true;
  }

  // -----------------------------------------------------------------------
  // Step 7: OrganizationEarnings reversal + clawback.
  // -----------------------------------------------------------------------
  let organizationEarningsReversed = 0;
  // Only an organisation payout clawback writes the organisation's own audit
  // row; an expert clawback does not stand in for it.
  let orgClawbackAudited = false;
  // What each ORG row ACTUALLY absorbed, keyed by earning id — the org twin of
  // `appliedByEarning` above, for the identical reason.
  const appliedByOrgEarning = new Map<string, number>();

  for (const orgEarn of payment.organizationEarnings) {
    // `refundedAmountPaise` is the organisation's part only; the expert's is on their own earning.
    const orgShareRev = takes.org.get(orgEarn.id) ?? 0;
    if (orgShareRev <= 0) continue;

    // Capped at the organisation's share by the shared writer, as above.
    const orgReversal = await applyCappedOrgEarningReversal(
      tx,
      orgEarn,
      orgShareRev,
    );
    if (orgReversal.lostRace) {
      // Someone else owns this row's reversal now (or we only got the residual
      // after a re-read). Report it — and do NOT count the row as reversed by
      // this cascade unless this call actually moved paise.
      console.warn(
        `Org earnings ${orgEarn.id}: refund cascade CAS lost, ` +
          `${orgReversal.reversedPaise} paise applied of ${orgShareRev} ` +
          `(${orgReversal.refundedAmountPaise}/${orgEarn.orgSharePaise}).`,
      );
    }
    // What this row ACTUALLY absorbed; everything below reads it, never
    // `orgShareRev`. 0 means post nothing (`postLedgerTxn` throws on 0).
    const orgApplied = orgReversal.reversedPaise;
    appliedByOrgEarning.set(orgEarn.id, orgApplied);
    if (orgApplied > 0) organizationEarningsReversed++;

    // Clawback: if this earnings row was already rolled into a payout
    // and that payout is COMPLETED (bank wire left), record the
    // clawback on the payout itself; the next payout nets it.
    if (
      orgEarn.orgPayoutId &&
      orgEarn.orgPayout?.status === "COMPLETED" &&
      orgApplied > 0
    ) {
      const debtPaise = await clawBackCompletedOrgPayout(tx, {
        orgPayout: { ...orgEarn.orgPayout, id: orgEarn.orgPayoutId },
        organizationId: orgEarn.organizationId,
        orgEarningsId: orgEarn.id,
        paymentId: payment.id,
        refundId: by.key,
        refundRowId: by.refundId,
        message: by.debtMessage,
        grossPaise: orgApplied,
        amountPaise: by.amountPaise,
        label: "Refund clawback initiated",
        initiatedByUserId: by.initiatedByUserId ?? null,
      });

      taxBack.set(orgEarn.id, orgApplied - debtPaise);
      clawbackInitiated = true;
      orgClawbackAudited = true;
    }
  }

  return {
    /** What each expert's and organisation's earning gave back that the caller still books, by id; absent means 0. */
    appliedByEarning,
    appliedByOrgEarning,
    expertEarningsReversed,
    organizationEarningsReversed,
    clawbackInitiated,
    taxBack,
    /** An organisation payout clawback wrote the organisation's audit row. */
    orgClawbackAudited,
  };
}
