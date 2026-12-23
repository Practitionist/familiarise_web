/**
 * The ONE CAS writer for an earning's refund, consultant or organisation, so
 * every REFUNDED writer shares the same status + amount predicate. Each change
 * to a consultant earning also writes its `ExpertEarningsReversal` row.
 */
import { EarningStatus } from "@prisma/client";

import { newId } from "@/lib/ids/new-id";
import type { PrismaLike, Tx } from "@/lib/prisma";
import { assertEarningStatusTransitionLegal } from "@/lib/payments/payouts/earning-status";

/** Legal sources for a consultant earning -> REFUNDED. REFUNDED is terminal. */
export const REFUNDABLE_EARNING_SOURCE: EarningStatus[] = [
  EarningStatus.PENDING,
  EarningStatus.PENDING_TRUST,
  EarningStatus.HELD,
  EarningStatus.READY,
  EarningStatus.BATCHED,
  EarningStatus.PAID,
];

/** The org twin's set: spelled out so the two tables can diverge in one line. */
export const REFUNDABLE_ORG_EARNING_SOURCE: EarningStatus[] = [
  EarningStatus.PENDING,
  EarningStatus.PENDING_TRUST,
  EarningStatus.HELD,
  EarningStatus.READY,
  EarningStatus.BATCHED,
  EarningStatus.PAID,
];

export type EarningReversalOutcome = {
  /**
   * Paise actually written (<= request): the ONLY figure to post to the ledger
   * or TDS. 0 = refused, post nothing (`postLedgerTxn` throws on 0).
   */
  reversedPaise: number;
  /** `refundedSharePaise` as it stands after this call. */
  refundedSharePaise: number;
  /** The row now sits at/over its share (or was already REFUNDED). */
  fullyRefunded: boolean;
  /** A concurrent writer won the CAS; the value here is the re-read state. */
  lostRace: boolean;
};

/** What reversed a consultant earning: a refund or a returned credit (its `credits_` Refund row), a lost chargeback, or a close goodwill had covered. */
export type EarningReversalSource =
  | { cause: "REFUND" | "CREDIT_RETURN"; refundId: string }
  | { cause: "CHARGEBACK"; disputeId: string }
  | { cause: "GOODWILL_COVERED" };

/** The same outcome, named for the org twin's column. */
export type OrgEarningReversalOutcome = {
  reversedPaise: number;
  /** `refundedAmountPaise` as it stands after this call. */
  refundedAmountPaise: number;
  fullyRefunded: boolean;
  lostRace: boolean;
};

/** One compare-and-set, decided once: `take` is the paise reversed, `next` the total after it. */
type ReversalStep = {
  id: string;
  /** The exact pre-read status the WHERE pins. */
  from: EarningStatus;
  /** The cumulative reversal the WHERE pins. */
  pin: number;
  take: number;
  next: number;
  terminal: boolean;
};

/** Everything that differs between the two tables, typed per table. */
type ReversalRail = {
  label: string;
  /** Legal sources; the CAS also pins the exact pre-read status. */
  refundableSource: EarningStatus[];
  /** Applies the step; true when the CAS won. */
  cas(step: ReversalStep): Promise<boolean>;
  read(id: string): Promise<{ status: EarningStatus; reversed: number } | null>;
};

/** A caller row, normalised. `total` is the cap; `reversed` is the pin. */
type ReversalInput = {
  id: string;
  status: EarningStatus;
  total: number;
  reversed: number | null;
};

type CappedReversalOutcome = {
  reversedPaise: number;
  /** Neutral spelling of `reversed` after this call, on either table. */
  reversedTotalPaise: number;
  fullyRefunded: boolean;
  lostRace: boolean;
};

/** The consultant rail writes the reversal's row in the same transaction as every CAS it wins. */
const consultantRail = (
  tx: Tx,
  refundableSource: EarningStatus[],
  source: EarningReversalSource,
): ReversalRail => ({
  label: "Earnings",
  refundableSource,
  cas: async (step) => {
    const { count } = await tx.expertEarnings.updateMany({
      where: {
        id: step.id,
        status: step.from,
        refundedSharePaise: step.pin,
      },
      data: {
        refundedSharePaise: step.next,
        ...(step.terminal && { status: EarningStatus.REFUNDED }),
      },
    });
    if (count === 0) return false;
    // The payout is stamped by the insert trigger from the earning row.
    await tx.expertEarningsReversal.create({
      data: {
        id: newId(),
        expertEarningsId: step.id,
        amountPaise: step.take,
        refundedTotalPaise: step.next,
        fromStatus: step.from,
        ...source,
      },
    });
    return true;
  },
  read: async (id) => {
    const r = await tx.expertEarnings.findUnique({
      where: { id },
      select: { status: true, refundedSharePaise: true },
    });
    return r && { status: r.status, reversed: Number(r.refundedSharePaise) };
  },
});

/** The org rail keeps no reversal rows, so it takes no source. */
const organizationRail = (db: PrismaLike): ReversalRail => ({
  label: "Org earnings",
  refundableSource: REFUNDABLE_ORG_EARNING_SOURCE,
  cas: async (step) =>
    (
      await db.organizationEarnings.updateMany({
        where: {
          id: step.id,
          status: step.from,
          refundedAmountPaise: step.pin,
        },
        data: {
          refundedAmountPaise: step.next,
          ...(step.terminal && { status: EarningStatus.REFUNDED }),
        },
      })
    ).count > 0,
  read: async (id) => {
    const r = await db.organizationEarnings.findUnique({
      where: { id },
      select: { status: true, refundedAmountPaise: true },
    });
    return r && { status: r.status, reversed: Number(r.refundedAmountPaise) };
  },
});

/**
 * CAS writer: WHERE pins the exact pre-read status (which must be a legal
 * source) and the cumulative reversal; the write is the absolute
 * `min(total, pre + request)`. A refusal re-reads once and takes the residual.
 */
async function applyCappedReversal(
  rail: ReversalRail,
  row: ReversalInput,
  requestPaise: number,
): Promise<CappedReversalOutcome> {
  let current = row;
  for (let attempt = 0; attempt < 2; attempt++) {
    const alreadyRefunded = current.reversed ?? 0;
    // The cap, re-derived against the freshest read on every attempt.
    const take = Math.min(
      requestPaise,
      Math.max(0, current.total - alreadyRefunded),
    );

    if (take <= 0) {
      return {
        reversedPaise: 0,
        reversedTotalPaise: alreadyRefunded,
        fullyRefunded:
          alreadyRefunded >= current.total ||
          current.status === EarningStatus.REFUNDED,
        lostRace: attempt > 0,
      };
    }

    const nextReversed = alreadyRefunded + take;
    const fullyRefunded = nextReversed >= current.total;
    // Asserted here, not in callers, so no caller can bypass it.
    if (fullyRefunded) {
      assertEarningStatusTransitionLegal(
        current.id,
        current.status,
        EarningStatus.REFUNDED,
      );
    }

    // A row that moved out of the caller's legal sources (e.g. BATCHED -> PAID
    // for a non-force caller) is refused, never reversed.
    if (!rail.refundableSource.includes(current.status)) {
      return {
        reversedPaise: 0,
        reversedTotalPaise: alreadyRefunded,
        fullyRefunded: current.status === EarningStatus.REFUNDED,
        lostRace: attempt > 0,
      };
    }

    const step: ReversalStep = {
      id: current.id,
      from: current.status,
      pin: alreadyRefunded,
      take,
      next: nextReversed,
      terminal: fullyRefunded,
    };
    if (await rail.cas(step)) {
      return {
        // The same `take` the consultant rail wrote as the row's amount.
        reversedPaise: step.take,
        reversedTotalPaise: nextReversed,
        fullyRefunded,
        // attempt > 0 => the first CAS was refused and this is the residual.
        lostRace: attempt > 0,
      };
    }

    const fresh = await rail.read(current.id);
    if (!fresh) {
      // The row is gone; nothing to reverse and nothing to report against.
      return {
        reversedPaise: 0,
        reversedTotalPaise: alreadyRefunded,
        fullyRefunded: false,
        lostRace: true,
      };
    }
    current = { ...current, status: fresh.status, reversed: fresh.reversed };
  }

  // Two refusals in a row: report, never claim a write that did not happen.
  console.warn(
    `${rail.label} ${row.id}: capped reversal CAS refused twice, leaving ` +
      `${requestPaise} paise unapplied (share ${row.total}, ` +
      `refunded ${row.reversed}).`,
  );
  return {
    reversedPaise: 0,
    reversedTotalPaise: row.reversed ?? 0,
    fullyRefunded: false,
    lostRace: true,
  };
}

/**
 * The consultant rail, inside the caller's transaction: every change it makes
 * writes one row naming `source`. A caller narrows `refundableSource` to the
 * statuses it may reverse.
 */
export async function applyCappedEarningReversal(
  tx: Tx,
  row: {
    id: string;
    expertSharePaise: number;
    refundedSharePaise: number;
    status: EarningStatus;
  },
  requestPaise: number,
  source: EarningReversalSource,
  refundableSource: EarningStatus[] = REFUNDABLE_EARNING_SOURCE,
): Promise<EarningReversalOutcome> {
  const out = await applyCappedReversal(
    consultantRail(tx, refundableSource, source),
    {
      id: row.id,
      status: row.status,
      total: row.expertSharePaise,
      reversed: row.refundedSharePaise,
    },
    requestPaise,
  );
  return {
    reversedPaise: out.reversedPaise,
    refundedSharePaise: out.reversedTotalPaise,
    fullyRefunded: out.fullyRefunded,
    lostRace: out.lostRace,
  };
}

/** The `OrganizationEarnings` twin: same CAS, different column names. */
export async function applyCappedOrgEarningReversal(
  db: PrismaLike,
  row: {
    id: string;
    orgSharePaise: number;
    refundedAmountPaise: number;
    status: EarningStatus;
  },
  requestPaise: number,
): Promise<OrgEarningReversalOutcome> {
  const out = await applyCappedReversal(
    organizationRail(db),
    {
      id: row.id,
      status: row.status,
      total: row.orgSharePaise,
      reversed: row.refundedAmountPaise,
    },
    requestPaise,
  );
  return {
    reversedPaise: out.reversedPaise,
    refundedAmountPaise: out.reversedTotalPaise,
    fullyRefunded: out.fullyRefunded,
    lostRace: out.lostRace,
  };
}
