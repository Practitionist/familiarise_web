/** The terms a contract form holds and the fields of the requests they become. */
import { dayKey, dayStart, todayKey } from "@/lib/dashboard/org-commerce/days";
import { renewedEnd } from "@/lib/enterprise/contract-term";
import { licencePeriodCarriesOn } from "@/lib/enterprise/licence-period";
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

/**
 * A renewal starts today, or on the day a lapsed contract ended, and ends a
 * term after the old end. `replacedEnd` is the end of the contract this one
 * renewed, when it did.
 */
export function renewalTerms(c: Contract, replacedEnd: string | null): Terms {
  const now = termsOf(c);
  if (!c.effectiveTo) return { ...now, from: todayKey() };
  const end = new Date(c.effectiveTo);
  const next = renewedEnd(
    { effectiveFrom: new Date(c.effectiveFrom), effectiveTo: end },
    replacedEnd ? new Date(replacedEnd) : null,
  );
  return {
    ...now,
    from: end < new Date() ? dayKey(c.effectiveTo) : todayKey(),
    to: dayKey(next.toISOString()),
  };
}

function paiseOf(rupees: string): number | null {
  if (!/^\d+(\.\d{1,2})?$/.test(rupees.trim())) return null;
  const paise = Math.round(Number(rupees) * 100);
  return Number.isSafeInteger(paise) && paise > 0 ? paise : null;
}

type Refused = { ok: false; error: string };
const refused = (error: string): Refused => ({ ok: false, error });

export function readDays(
  t: Pick<Terms, "from" | "to">,
): Refused | { ok: true; from: Date; to: Date | null } {
  const from = dayStart(t.from);
  if (!from) return refused("Choose the day it starts.");
  const to = t.to ? dayStart(t.to) : null;
  if (t.to && !to) return refused("The end date isn’t a date.");
  if (to && to <= from) {
    return refused("The end date must be after the start date.");
  }
  return { ok: true, from, to };
}

export function readPaymentDays(days: string): number | null {
  const n = Number.parseInt(days, 10);
  return Number.isFinite(n) && n >= 1 && n <= 120 ? n : null;
}

/** The term fields both the create and the replace routes take, or why not yet. */
interface TermFields {
  effectiveFrom: string;
  effectiveTo: string | null;
  autoRenew: boolean;
  paymentTermsDays?: number;
  licenseModel?: "FLAT_FEE" | "PER_SEAT";
  licenseCycle?: Terms["cycle"];
  licenseFeePaise?: number;
  licenseRatePerSeatPaise?: number;
}

export function readTerms(
  t: Terms,
  funding: Funding | null,
): Refused | { ok: true; fields: TermFields } {
  const days = readDays(t);
  if (!days.ok) return days;
  const fields: TermFields = {
    effectiveFrom: days.from.toISOString(),
    effectiveTo: days.to ? days.to.toISOString() : null,
    autoRenew: t.autoRenew,
  };
  if (hasPaymentDays(funding)) {
    const n = readPaymentDays(t.days);
    if (n === null) return refused("Days to pay must be between 1 and 120.");
    fields.paymentTermsDays = n;
  }
  const amount = t.model === "FLAT_FEE" ? t.fee : t.rate;
  if (funding === "LICENSE" && amount.trim() !== "") {
    const paise = paiseOf(amount);
    if (paise === null)
      return refused("Enter the fee as an amount above zero.");
    fields.licenseModel = t.model;
    fields.licenseCycle = t.cycle;
    if (t.model === "FLAT_FEE") fields.licenseFeePaise = paise;
    else fields.licenseRatePerSeatPaise = paise;
  }
  return { ok: true, fields };
}

/** Whether the licence period running now goes on under the new terms, by the server's own rule. */
export function periodCarriesOn(
  c: Contract,
  t: Terms,
  reason: "RENEWAL" | "AMENDMENT",
): boolean {
  const was = c.subscription;
  if (!was) return true;
  const typedFee = paiseOf(t.model === "FLAT_FEE" ? t.fee : t.rate);
  return licencePeriodCarriesOn({
    reason,
    inTerm: !c.effectiveTo || Date.parse(c.effectiveTo) > Date.now(),
    was,
    next: {
      model: t.model,
      cycle: t.cycle,
      flatFeePaise: typedFee ?? was.flatFeePaise,
      ratePerSeatPaise: typedFee ?? was.ratePerSeatPaise,
    },
  });
}

interface DraftBody {
  effectiveFrom?: string;
  effectiveTo?: string | null;
  paymentTermsDays?: number;
  purchaseOrderId?: string | null;
  autoRenew?: boolean;
}

/**
 * A draft's edit: only what changed is sent, so an untouched day keeps its
 * stored time.
 */
export function draftChanges(
  saved: Terms,
  next: Terms,
): Refused | { ok: true; body: DraftBody } {
  const body: DraftBody = {};
  const days = readDays(next);
  if (!days.ok) return days;
  if (next.from !== saved.from) body.effectiveFrom = days.from.toISOString();
  if (next.to !== saved.to) {
    body.effectiveTo = days.to ? days.to.toISOString() : null;
  }
  if (next.days !== saved.days) {
    const n = readPaymentDays(next.days);
    if (n === null) return refused("Days to pay must be between 1 and 120.");
    body.paymentTermsDays = n;
  }
  if (next.po !== saved.po) body.purchaseOrderId = next.po || null;
  if (next.autoRenew !== saved.autoRenew) body.autoRenew = next.autoRenew;
  return { ok: true, body };
}
