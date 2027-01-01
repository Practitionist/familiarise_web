/**
 * The one reading of what a deductee was credited in a financial-year quarter, from the stored TDS
 * records. The return draft files it and the TDS tab shows it.
 */

import prisma from "@/lib/prisma";
import type { Prisma } from "@prisma/client";

import { tdsDeducteeKey, type TdsDeducteeType } from "./tds-return";

/** One withholding record, in the shape the reading needs. */
export type QuarterRecord = {
  expertProfileId: string | null;
  organizationId: string | null;
  tdsSection: string | null;
  tdsRateBps?: number | null;
  cumulativeAmountCreditedPaise: bigint | number;
  tdsAmountPaise: bigint | number;
  isReversal: boolean;
  isReportedInForm26Q: boolean;
  payout?: {
    id: string;
    amountPaise: number;
    status: string;
  } | null;
  orgPayout?: {
    id: string;
    netPayoutPaise: number;
    status: string;
  } | null;
};

/** What one deductee's records of a section add up to in a quarter. */
export type QuarterCredit = {
  deducteeType: TdsDeducteeType;
  deducteeId: string;
  windowMaxCumulativePaise: number;
  linkedCompletedBasePaise: number;
  reversalBaseReductionPaise: number;
  linkedReversalBaseReductionPaise: number;
  unlinkedPositiveBasePaise: number;
  firstUnlinkedCumPaise: number | null;
  prevCumulativePaise: number;
  hasLinkedPayouts: boolean;
  hasFiledRecords: boolean;
  hasDueRecords: boolean;
  seenPayoutIds: Set<string>;
  tdsNetPaise: number;
  reversalPaise: number;
  section: string | null;
};

/** The deductee a record names; a record that names none is skipped, never filed against an empty PAN. */
export function deducteeOf(
  record: Pick<QuarterRecord, "expertProfileId" | "organizationId">,
): { type: TdsDeducteeType; id: string } | null {
  if (record.expertProfileId) {
    return { type: "EXPERT", id: record.expertProfileId };
  }
  if (record.organizationId) {
    return { type: "ORGANIZATION", id: record.organizationId };
  }
  return null;
}

function createEmptyDeducteeAcc(
  deductee: { type: TdsDeducteeType; id: string },
  section: string | null,
): QuarterCredit {
  return {
    deducteeType: deductee.type,
    deducteeId: deductee.id,
    windowMaxCumulativePaise: 0,
    linkedCompletedBasePaise: 0,
    reversalBaseReductionPaise: 0,
    linkedReversalBaseReductionPaise: 0,
    unlinkedPositiveBasePaise: 0,
    firstUnlinkedCumPaise: null,
    prevCumulativePaise: 0,
    hasLinkedPayouts: false,
    hasFiledRecords: false,
    hasDueRecords: false,
    seenPayoutIds: new Set<string>(),
    tdsNetPaise: 0,
    reversalPaise: 0,
    section,
  };
}

function accumulateReversalRecord(acc: QuarterCredit, r: QuarterRecord): void {
  acc.reversalPaise += Number(r.tdsAmountPaise);
  if (!r.tdsRateBps || r.tdsRateBps <= 0) {
    return;
  }
  const baseReduction = Math.round(
    (Math.abs(Number(r.tdsAmountPaise)) * 10_000) / r.tdsRateBps,
  );
  const hasCompletedLinkedPayout =
    r.payout?.status === "COMPLETED" || r.orgPayout?.status === "COMPLETED";
  if (hasCompletedLinkedPayout) {
    acc.linkedReversalBaseReductionPaise += baseReduction;
    acc.reversalBaseReductionPaise += baseReduction;
    return;
  }
  if (!r.payout && !r.orgPayout) {
    acc.reversalBaseReductionPaise += baseReduction;
  }
}

function accumulatePositiveRecord(
  acc: QuarterCredit,
  r: QuarterRecord,
  cum: number,
): void {
  acc.tdsNetPaise += Number(r.tdsAmountPaise);
  if (r.payout) {
    acc.hasLinkedPayouts = true;
    if (
      r.payout.status === "COMPLETED" &&
      !acc.seenPayoutIds.has(`c:${r.payout.id}`)
    ) {
      acc.seenPayoutIds.add(`c:${r.payout.id}`);
      acc.linkedCompletedBasePaise += r.payout.amountPaise;
    }
    return;
  }
  if (r.orgPayout) {
    acc.hasLinkedPayouts = true;
    if (
      r.orgPayout.status === "COMPLETED" &&
      !acc.seenPayoutIds.has(`o:${r.orgPayout.id}`)
    ) {
      acc.seenPayoutIds.add(`o:${r.orgPayout.id}`);
      acc.linkedCompletedBasePaise += r.orgPayout.netPayoutPaise;
    }
    return;
  }
  if (acc.prevCumulativePaise > 0) {
    acc.unlinkedPositiveBasePaise += Math.max(0, cum - acc.prevCumulativePaise);
  } else if (r.tdsRateBps && r.tdsRateBps > 0 && Number(r.tdsAmountPaise) > 0) {
    acc.unlinkedPositiveBasePaise += Math.round(
      (Math.max(0, Number(r.tdsAmountPaise)) * 10_000) / r.tdsRateBps,
    );
  } else if (acc.firstUnlinkedCumPaise === null) {
    acc.firstUnlinkedCumPaise = cum;
  }
}

/**
 * A quarter's records, oldest first, added up per deductee and section. A credit is the sum of the
 * completed payouts behind it, less what its reversals returned; the running total is read only for
 * records with no payout linked.
 */
export function accumulateByDeductee(
  records: QuarterRecord[],
): Map<string, QuarterCredit> {
  const byDeductee = new Map<string, QuarterCredit>();
  // The running cumulative belongs to the deductee, whichever section a record carries.
  const prevCumulativeByDeductee = new Map<string, number>();
  for (const r of records) {
    const deductee = deducteeOf(r);
    if (!deductee) continue;

    const deducteeKey = tdsDeducteeKey(deductee.type, deductee.id);
    // One line per deductee and section: a record keeps the section it was withheld under.
    const key = `${deducteeKey}:${r.tdsSection ?? ""}`;
    let acc = byDeductee.get(key);
    if (!acc) {
      acc = createEmptyDeducteeAcc(deductee, r.tdsSection);
      byDeductee.set(key, acc);
    }
    acc.prevCumulativePaise = prevCumulativeByDeductee.get(deducteeKey) ?? 0;
    const cum = Number(r.cumulativeAmountCreditedPaise);
    // A reversal repeats its original's running total, which can be an earlier year's.
    if (!r.isReversal) {
      acc.windowMaxCumulativePaise = Math.max(
        acc.windowMaxCumulativePaise,
        cum,
      );
    }
    if (r.isReportedInForm26Q) {
      acc.hasFiledRecords = true;
    } else {
      acc.hasDueRecords = true;
      if (r.isReversal) {
        accumulateReversalRecord(acc, r);
      } else {
        accumulatePositiveRecord(acc, r, cum);
      }
    }
    // A reversal carries its original's cumulative, so only a credit moves the cursor.
    if (!r.isReversal) prevCumulativeByDeductee.set(deducteeKey, cum);
  }
  return byDeductee;
}

/** Each deductee's highest running total in the quarters of the year before `quarter`. */
export function runningTotalsBefore(
  yearRecords: readonly YearRecord[],
  quarter: number,
): Map<string, number> {
  const totals = new Map<string, number>();
  for (const record of yearRecords) {
    const deductee = deducteeOf(record);
    if (!deductee || record.quarter >= quarter) continue;
    const key = tdsDeducteeKey(deductee.type, deductee.id);
    const total = Number(record.cumulativeAmountCreditedPaise);
    totals.set(key, Math.max(totals.get(key) ?? 0, total));
  }
  return totals;
}

/** What each line of a quarter was credited, in paise; below zero when its reversals returned more than it was paid. */
export function creditedByLine(
  byLine: ReadonlyMap<string, QuarterCredit>,
  totalsBefore: ReadonlyMap<string, number>,
): { line: QuarterCredit; creditedPaise: number }[] {
  const keyOf = (line: QuarterCredit) =>
    tdsDeducteeKey(line.deducteeType, line.deducteeId);
  const sectionsOf = new Map<string, number>();
  for (const line of byLine.values()) {
    sectionsOf.set(keyOf(line), (sectionsOf.get(keyOf(line)) ?? 0) + 1);
  }
  return [...byLine.values()].map((line) => {
    const before = totalsBefore.get(keyOf(line)) ?? 0;
    const firstUnlinkedPaise =
      line.firstUnlinkedCumPaise === null
        ? 0
        : Math.max(0, line.firstUnlinkedCumPaise - before);
    // The high-water mark covers every section and every filed record, so a split or part-filed line sums its own records.
    const fromRecords =
      line.hasLinkedPayouts ||
      line.hasFiledRecords ||
      (sectionsOf.get(keyOf(line)) ?? 0) > 1;
    const grossPaise = fromRecords
      ? line.linkedCompletedBasePaise +
        line.unlinkedPositiveBasePaise +
        firstUnlinkedPaise
      : line.windowMaxCumulativePaise - before;
    return {
      line,
      creditedPaise: grossPaise - line.reversalBaseReductionPaise,
    };
  });
}

const YEAR_RECORD_SELECT = {
  id: true,
  quarter: true,
  expertProfileId: true,
  organizationId: true,
  tdsSection: true,
  tdsRateBps: true,
  cumulativeAmountCreditedPaise: true,
  tdsAmountPaise: true,
  isReversal: true,
  isReportedInForm26Q: true,
  payout: { select: { id: true, amountPaise: true, status: true } },
  orgPayout: { select: { id: true, netPayoutPaise: true, status: true } },
} satisfies Prisma.TDSRecordSelect;
type YearRecord = Awaited<ReturnType<typeof readYearRecords>>[number];

/** A year's records up to the end of `throughQuarter`, oldest first; `deductees` narrows them to those people. */
export function readYearRecords(
  financialYear: string,
  throughQuarter: number,
  deductees: Prisma.TDSRecordWhereInput = {},
) {
  return prisma.tDSRecord.findMany({
    relationLoadStrategy: "join",
    where: { ...deductees, financialYear, quarter: { lte: throughQuarter } },
    orderBy: [
      { createdAt: "asc" },
      { cumulativeAmountCreditedPaise: "asc" },
      { id: "asc" },
    ],
    select: YEAR_RECORD_SELECT,
  });
}

/** What each deductee was credited in `quarter`, by {@link tdsDeducteeKey}, filed records included. */
export function quarterCredits(
  yearRecords: readonly YearRecord[],
  quarter: number,
): Map<string, number> {
  const byLine = accumulateByDeductee(
    yearRecords
      .filter((record) => record.quarter === quarter)
      .map((record) => ({ ...record, isReportedInForm26Q: false })),
  );
  const credits = new Map<string, number>();
  for (const { line, creditedPaise } of creditedByLine(
    byLine,
    runningTotalsBefore(yearRecords, quarter),
  )) {
    const key = tdsDeducteeKey(line.deducteeType, line.deducteeId);
    credits.set(key, (credits.get(key) ?? 0) + Math.max(0, creditedPaise));
  }
  return credits;
}
