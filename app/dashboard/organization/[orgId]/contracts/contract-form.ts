/** The terms a contract form holds and the fields of the requests they become. */
import { dayKey, dayStart, todayKey } from "@/lib/dashboard/org-commerce/days";
import type { Contract, Funding } from "./contract-api";
import { hasPaymentDays } from "./contract-words";

export interface Terms {
  from: string;
  to: string;
  days: string;
  /** Empty for no purchase order. */
  po: string;
  autoRenew: boolean;
  model: "FLAT_FEE" | "PER_SEAT";
  cycle: "MONTHLY" | "QUARTERLY" | "ANNUAL";
  fee: string;
  rate: string;
}

export const emptyTerms = (): Terms => ({
  from: todayKey(),
  to: "",
  days: "30",
  po: "",
  autoRenew: false,
  model: "FLAT_FEE",
  cycle: "ANNUAL",
  fee: "",
  rate: "",
});

const typed = (paise: number | null | undefined) =>
  paise === null || paise === undefined ? "" : String(paise / 100);

export const termsOf = (c: Contract): Terms => ({
  from: dayKey(c.effectiveFrom),
  to: c.effectiveTo ? dayKey(c.effectiveTo) : "",
  days: String(c.paymentTermsDays),
  po: c.purchaseOrder?.id ?? "",
  autoRenew: c.autoRenew,
  model: c.subscription?.model ?? "FLAT_FEE",
  cycle: c.subscription?.cycle ?? "ANNUAL",
  fee: typed(c.subscription?.flatFeePaise),
  rate: typed(c.subscription?.ratePerSeatPaise),
});

/** A renewal starts where the contract ends and runs as long. */
export function renewalTerms(c: Contract): Terms {
  const now = termsOf(c);
  if (!c.effectiveTo) return now;
  const end = Date.parse(c.effectiveTo);
  const length = Math.max(86_400_000, end - Date.parse(c.effectiveFrom));
  return {
    ...now,
    from: dayKey(c.effectiveTo),
    to: dayKey(new Date(end + length).toISOString()),
  };
}

function paiseOf(rupees: string): number | null {
  if (!/^\d+(\.\d{1,2})?$/.test(rupees.trim())) return null;
  const paise = Math.round(Number(rupees) * 100);
  return Number.isSafeInteger(paise) && paise > 0 ? paise : null;
}

export function readDays(t: Pick<Terms, "from" | "to">) {
  const from = dayStart(t.from);
  if (!from) return { error: "Choose the day it starts." };
  const to = t.to ? dayStart(t.to) : null;
  if (t.to && !to) return { error: "The end date isn’t a date." };
  if (to && to <= from) {
    return { error: "The end date must be after the start date." };
  }
  return { from, to };
}

export function readPaymentDays(days: string): number | null {
  const n = Number.parseInt(days, 10);
  return Number.isFinite(n) && n >= 1 && n <= 120 ? n : null;
}

/** The term fields both the create and the replace routes take, or why not yet. */
export function readTerms(t: Terms, funding: Funding | null) {
  const days = readDays(t);
  if ("error" in days) return days;
  const fields: {
    effectiveFrom: string;
    effectiveTo: string | null;
    autoRenew: boolean;
    paymentTermsDays?: number;
    licenseModel?: "FLAT_FEE" | "PER_SEAT";
    licenseCycle?: Terms["cycle"];
    licenseFeePaise?: number;
    licenseRatePerSeatPaise?: number;
  } = {
    effectiveFrom: days.from.toISOString(),
    effectiveTo: days.to ? days.to.toISOString() : null,
    autoRenew: t.autoRenew,
  };
  if (hasPaymentDays(funding)) {
    const n = readPaymentDays(t.days);
    if (n === null) return { error: "Days to pay must be between 1 and 120." };
    fields.paymentTermsDays = n;
  }
  const amount = t.model === "FLAT_FEE" ? t.fee : t.rate;
  if (funding === "LICENSE" && amount.trim() !== "") {
    const paise = paiseOf(amount);
    if (paise === null)
      return { error: "Enter the fee as an amount above zero." };
    fields.licenseModel = t.model;
    fields.licenseCycle = t.cycle;
    if (t.model === "FLAT_FEE") fields.licenseFeePaise = paise;
    else fields.licenseRatePerSeatPaise = paise;
  }
  return { fields };
}

/**
 * A draft's edit: only what changed is sent, so an untouched day keeps its
 * stored time.
 */
export function draftChanges(saved: Terms, next: Terms) {
  const body: {
    effectiveFrom?: string;
    effectiveTo?: string | null;
    paymentTermsDays?: number;
    purchaseOrderId?: string | null;
    autoRenew?: boolean;
  } = {};
  const days = readDays(next);
  if ("error" in days) return days;
  if (next.from !== saved.from) body.effectiveFrom = days.from.toISOString();
  if (next.to !== saved.to) {
    body.effectiveTo = days.to ? days.to.toISOString() : null;
  }
  if (next.days !== saved.days) {
    const n = readPaymentDays(next.days);
    if (n === null) return { error: "Days to pay must be between 1 and 120." };
    body.paymentTermsDays = n;
  }
  if (next.po !== saved.po) body.purchaseOrderId = next.po || null;
  if (next.autoRenew !== saved.autoRenew) body.autoRenew = next.autoRenew;
  return { body };
}
