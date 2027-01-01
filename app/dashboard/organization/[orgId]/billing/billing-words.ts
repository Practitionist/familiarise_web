/** Billing in words: how the organisation pays, and where each invoice stands. */
import type { FundingSource } from "@prisma/client";

import { dayAndMonth, longDay } from "@/lib/dashboard/org-commerce/days";
import { SETTLED_BY_CREDIT_NOTE_LABEL } from "@/lib/labels/org-labels";
import { toOperatorWallTime } from "@/lib/time/operator-zone";
import type { Tone } from "@/lib/ui/tone";
import type { OrgInvoice, OrgInvoiceStatus } from "./billing-api";

export const HOW_YOU_PAY: Record<FundingSource, string> = {
  INVOICE: "You pay by monthly invoice.",
  WALLET: "You pay from a prepaid wallet.",
  LICENSE: "You pay a licence fee.",
  PERSONAL: "Members pay for their own sessions and you pay them back.",
};

export const PAY_BY: Record<FundingSource, string> = {
  INVOICE: "Monthly invoice",
  WALLET: "Prepaid wallet",
  LICENSE: "Licence fee",
  PERSONAL: "Members pay, you pay them back",
};

/** What changes for a booking under each way of paying. */
export const WHAT_IT_MEANS: Record<FundingSource, string> = {
  INVOICE: "Bookings are added up and sent to you once a month.",
  WALLET: "You add money first, and each booking takes from it.",
  LICENSE:
    "One fee covers the sessions on your programs. You need a contract with that fee before anyone can book.",
  PERSONAL:
    "Members pay with their own card. We keep the list of what you owe them, and you pay them yourself.",
};

const DAY_MS = 24 * 60 * 60 * 1000;

/** Whole days past the due date, counted from the first minute after it. */
export function daysLate(dueDate: string, now = Date.now()): number {
  return Math.max(0, Math.ceil((now - Date.parse(dueDate)) / DAY_MS));
}

export const lateText = (days: number) =>
  days === 1 ? "1 day late" : `${days} days late`;

export function invoiceStatusBadge(inv: {
  status: OrgInvoiceStatus;
  dueDate: string | null;
  settledByCreditNote: boolean;
}): { label: string; tone: Tone } {
  if (inv.settledByCreditNote) {
    return { label: SETTLED_BY_CREDIT_NOTE_LABEL, tone: "success" };
  }
  switch (inv.status) {
    case "DRAFT":
      return { label: "Draft", tone: "neutral" };
    case "ISSUED":
      return { label: "To pay", tone: "warning" };
    case "OVERDUE":
      return {
        label: inv.dueDate
          ? lateText(Math.max(1, daysLate(inv.dueDate)))
          : "Late",
        tone: "critical",
      };
    case "PAID":
      return { label: "Paid", tone: "success" };
    case "REFUNDED":
      return { label: "Refunded", tone: "neutral" };
    case "VOID":
    case "CANCELLED":
      return { label: "Cancelled", tone: "neutral" };
  }
}

export const isPayable = (status: OrgInvoiceStatus) =>
  status === "ISSUED" || status === "OVERDUE";

/** This year's day without the year. */
export function shortDate(iso: string, now = new Date()): string {
  return toOperatorWallTime(iso).slice(0, 4) ===
    toOperatorWallTime(now).slice(0, 4)
    ? dayAndMonth(iso)
    : longDay(iso);
}

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

/** What the invoice covers: a month's sessions, a licence period, or neither known. */
export function invoiceCovers(
  inv: Pick<OrgInvoice, "contractId" | "billingCycleStart" | "billingCycleEnd">,
): string | null {
  if (!inv.billingCycleStart || !inv.billingCycleEnd) return null;
  if (inv.contractId) {
    return `Licence from ${shortDate(inv.billingCycleStart)}`;
  }
  const month = Number(toOperatorWallTime(inv.billingCycleStart).slice(5, 7));
  return `${MONTHS[month - 1]} sessions`;
}

/** A financial year by the year it starts: 2026 reads "2026–27". */
export const yearLabel = (startYear: number) =>
  `${startYear}–${String((startYear + 1) % 100).padStart(2, "0")}`;

export const counted = (n: number, one: string, many = `${one}s`) =>
  `${n} ${n === 1 ? one : many}`;
