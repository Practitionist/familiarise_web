/**
 * One earning or TDS record as cells of the expert's CSV, in India time.
 * Pure and Prisma-free, so the export route and the Earnings page share its words.
 */

import { indianFyQuarterOf } from "@/lib/compliance/tds-return";
import { escapeCsvField } from "@/lib/csv/keyset-export";
import { PAYOUT_ZONE } from "@/lib/dashboard/earnings-state";
import { planTypeTitle } from "@/lib/labels/plan-labels";
import { EARNING_STATUS_BADGE } from "@/lib/labels/session-labels";
import type {
  ExpertEarningRow,
  ExpertTdsRecordRow,
} from "@/lib/data/expert-earnings-analytics";
import { formatInViewerZone } from "@/lib/time/viewer-zone";

const COLUMNS = [
  "Record Type",
  "Financial Year",
  "Quarter",
  "Date",
  "Reference ID",
  "Title / Section",
  "Attribution / Filing Status",
  "Gross Amount (INR)",
  "Platform Fee (INR)",
  "Net Expert Share (INR)",
  "FY Cumulative Credited (INR)",
  "TDS Deducted (INR)",
  "TDS Rate (%)",
  "Form 16A (Form 131) / Challan",
  "Earning Status",
  "Refunded Share (INR)",
] as const;

export const EARNINGS_CSV_COLUMN_COUNT = COLUMNS.length;

/** The header line behind a byte-order mark, without which Excel misreads the file's UTF-8. */
export const EARNINGS_CSV_HEADER = `\uFEFF${COLUMNS.map(escapeCsvField).join(",")}\n`;

/** A line of the file. */
export type EarningsCsvRow =
  | { type: "EARNING"; earning: ExpertEarningRow }
  | { type: "TDS"; record: ExpertTdsRecordRow };

const rupees = (paise: number) => (paise / 100).toFixed(2);

export const earningDay = (at: string | Date) =>
  formatInViewerZone(at, PAYOUT_ZONE, "d MMM yyyy");

export function formatBpsPercent(bps: number): string {
  const pct = bps / 100;
  return `${bps % 100 === 0 ? pct.toFixed(0) : pct.toFixed(2)}%`;
}

export function normalizeTdsSection(
  section: string | null | undefined,
): string {
  if (!section || section === "194O") return "194-O";
  return section;
}

/** The plan's title, else its type's word, else "Booking". */
export function earningTitle(e: {
  title: string | null;
  payment: { appointment: { appointmentType: string } | null };
}): string {
  const type = e.payment.appointment?.appointmentType;
  return e.title ?? (type ? planTypeTitle(type) : "Booking");
}

function earningSourceLabel(e: ExpertEarningRow): string {
  if (e.sponsorOrgName) return `Sponsored (${e.sponsorOrgName})`;
  const isWaived =
    e.grossAmountPaise > 0 &&
    (e.payment.platformFeeBps === 0 || e.platformFeePaise === 0);
  if (isWaived) return "Fee waived (0%)";
  const rateSuffix =
    typeof e.payment.platformFeeBps === "number"
      ? ` (${formatBpsPercent(e.payment.platformFeeBps)})`
      : "";
  return e.payment.attributionSource === "OWN_LINK"
    ? `Own link${rateSuffix}`
    : `Marketplace${rateSuffix}`;
}

/** The cells of one line, before escaping. */
export function earningsCsvCells(row: EarningsCsvRow): string[] {
  if (row.type === "EARNING") {
    const e = row.earning;
    const { financialYear, quarter } = indianFyQuarterOf(e.createdAt);
    return [
      "EARNING",
      financialYear,
      `Q${quarter}`,
      earningDay(e.createdAt),
      e.id,
      earningTitle(e),
      earningSourceLabel(e),
      rupees(e.grossAmountPaise),
      rupees(e.platformFeePaise),
      rupees(e.expertSharePaise),
      "",
      "",
      "",
      "",
      e.practice && e.status !== "PAID" && e.status !== "REFUNDED"
        ? "Practice"
        : EARNING_STATUS_BADGE[e.status].label,
      rupees(
        e.status === "REFUNDED" ? e.expertSharePaise : e.refundedSharePaise,
      ),
    ];
  }
  const t = row.record;
  return [
    t.isReversal ? "TDS_REVERSAL" : "TDS_DEDUCTION",
    t.financialYear,
    `Q${t.quarter}`,
    earningDay(t.createdAt),
    t.payoutId ?? t.id,
    normalizeTdsSection(t.tdsSection),
    t.isReportedInForm26Q
      ? "Reported in Form 26Q (Form 140)"
      : "Pending Form 26Q (Form 140)",
    "",
    "",
    "",
    rupees(t.cumulativeAmountCreditedPaise),
    rupees(t.tdsAmountPaise),
    (t.tdsRateBps / 100).toFixed(2),
    t.certificateNumber ?? t.challanNumber ?? "",
    "",
    "",
  ];
}
