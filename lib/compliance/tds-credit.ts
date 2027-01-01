/**
 * The one reading of what a deductee was credited in a financial-year quarter, from the stored TDS
 * records. The return draft files it and the TDS tab shows it.
 */

import prisma from "@/lib/prisma";
import type { Prisma } from "@prisma/client";

import { tdsDeducteeKey, type TdsDeducteeType } from "./tds-return";

/** One withholding record, in the shape the reading needs. */
type QuarterRecord = {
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
    /** Tax withheld too much earlier that this payout gave back. */
    tdsCreditPaise: number;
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
  /** What its reversals took off the credit, less what a corrected ruling gave back. */
  reversalBaseReductionPaise: number;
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

/** The payout a record cites, whichever rail it is on, as the line counts it: once, and only when it completed. */
function linkedPayoutOf(r: QuarterRecord) {
  if (r.payout) {
    const { id, status, amountPaise } = r.payout;
    return { key: `c:${id}`, status, paise: amountPaise };
  }
  if (r.orgPayout) {
    const { id, status, netPayoutPaise } = r.orgPayout;
    return { key: `o:${id}`, status, paise: netPayoutPaise };
  }
  return null;
}

/** Credits the payout a record cites; false when it cites none. */
function creditLinkedPayout(acc: QuarterCredit, r: QuarterRecord): boolean {
  const payout = linkedPayoutOf(r);
  if (!payout) return false;
  acc.hasLinkedPayouts = true;
  if (payout.status === "COMPLETED" && !acc.seenPayoutIds.has(payout.key)) {
    acc.seenPayoutIds.add(payout.key);
    acc.linkedCompletedBasePaise += payout.paise;
  }
  return true;
}

function accumulateReversalRecord(acc: QuarterCredit, r: QuarterRecord): void {
  acc.reversalPaise += Number(r.tdsAmountPaise);
  // Tax withheld too much earlier, given back on this payout: the payout is a credit of its own and undoes none.
  if (r.payout && r.payout.tdsCreditPaise > 0) {
    creditLinkedPayout(acc, r);
    return;
  }
  if (!r.tdsRateBps || r.tdsRateBps <= 0) return;
  const payout = linkedPayoutOf(r);
  // The reversal of a payout that never completed moves nothing: its credit was never counted. A positive one is
  // pay given back after a corrected ruling, so it adds its credit again.
  if (!payout || payout.status === "COMPLETED") {
    acc.reversalBaseReductionPaise -= Math.round(
      (Number(r.tdsAmountPaise) * 10_000) / r.tdsRateBps,
    );
  }
}

function accumulatePositiveRecord(
  acc: QuarterCredit,
  r: QuarterRecord,
  cum: number,
): void {
  acc.tdsNetPaise += Number(r.tdsAmountPaise);
  if (creditLinkedPayout(acc, r)) return;
  if (acc.prevCumulativePaise > 0) {
    acc.unlinkedPositiveBasePaise += Math.max(0, cum - acc.prevCumulativePaise);
  } else if (r.tdsRateBps && r.tdsRateBps > 0 && Number(r.tdsAmountPaise) > 0) {
    acc.unlinkedPositiveBasePaise += Math.round(
      (Math.max(0, Number(r.tdsAmountPaise)) * 10_000) / r.tdsRateBps,
    );
  } else {
    acc.firstUnlinkedCumPaise ??= cum;
  }
}

/** One record on its line; `prevCumulativePaise` is the deductee's running total before it. */
function addRecord(
  acc: QuarterCredit,
  r: QuarterRecord,
  prevCumulativePaise: number,
): void {
  acc.prevCumulativePaise = prevCumulativePaise;
  const cum = Number(r.cumulativeAmountCreditedPaise);
  // A reversal repeats its original's running total, which can be an earlier year's.
  if (!r.isReversal) {
    acc.windowMaxCumulativePaise = Math.max(acc.windowMaxCumulativePaise, cum);
  }
  if (r.isReportedInForm26Q) {
    acc.hasFiledRecords = true;
    return;
  }
  acc.hasDueRecords = true;
  if (r.isReversal) accumulateReversalRecord(acc, r);
  else accumulatePositiveRecord(acc, r, cum);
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
    const acc =
      byDeductee.get(key) ?? createEmptyDeducteeAcc(deductee, r.tdsSection);
    byDeductee.set(key, acc);
    addRecord(acc, r, prevCumulativeByDeductee.get(deducteeKey) ?? 0);
    // A reversal carries its original's cumulative, so only a credit moves the cursor.
    if (!r.isReversal) {
      prevCumulativeByDeductee.set(
        deducteeKey,
        Number(r.cumulativeAmountCreditedPaise),
      );
    }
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
    // A reversal copies its original's running total, which can be an earlier year's, so only a credit sets it.
    if (!deductee || record.quarter >= quarter || record.isReversal) continue;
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
      : // A quarter with reversals alone has no running total of its own.
        Math.max(0, line.windowMaxCumulativePaise - before);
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
  payout: {
    select: { id: true, amountPaise: true, tdsCreditPaise: true, status: true },
  },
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
