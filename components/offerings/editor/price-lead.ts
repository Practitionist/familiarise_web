/**
 * The price field's opening sentence for a 1:1 plan: the lowest price the save
 * takes at the length typed so far, or that ₹0 is allowed where no floor binds.
 */
import { planWeeksOf } from "@/lib/booking/entitlement";
import {
  isShortPack,
  minPriceForPack,
  minPriceForSession,
} from "@/lib/payments/pricing/price-bounds";

export const FREE_OFFERING_HINT = "Use ₹0 for a free offering.";

type Values = Record<string, unknown>;

/** A positive number from the form, or null while the field is empty or invalid. */
function positive(value: unknown): number | null {
  const n = value === "" || value === null ? Number.NaN : Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

const lowest = (paise: number) =>
  `The lowest price at this length is ₹${(paise / 100).toLocaleString("en-IN")}.`;

export function sessionPriceLead(values: Values): string {
  const hours = positive(values.durationInHours);
  return hours ? lowest(minPriceForSession(Math.round(hours * 60))) : "";
}

export function mentorshipPriceLead(values: Values): string {
  const weeks = positive(values.durationInWeeks);
  if (!isShortPack(weeks)) return FREE_OFFERING_HINT;
  const hours = positive(values.sessionDurationInHours);
  const perWeek = positive(values.sessionsPerWeek);
  if (!hours || !perWeek || !Number.isInteger(perWeek)) return "";
  const sessions =
    planWeeksOf({ durationInWeeks: weeks, durationInMonths: 1 }) * perWeek;
  return lowest(minPriceForPack(Math.round(hours * 60), sessions));
}
