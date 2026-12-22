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

/** A typed length in whole minutes, or null while it comes to none. */
function minutesOf(hours: unknown): number | null {
  return positive(Math.round((positive(hours) ?? 0) * 60));
}

const lowest = (paise: number) =>
  `The lowest price at this length is ₹${(paise / 100).toLocaleString("en-IN")}.`;

export function sessionPriceLead(values: Values): string {
  const minutes = minutesOf(values.durationInHours);
  return minutes ? lowest(minPriceForSession(minutes)) : "";
}

export function mentorshipPriceLead(values: Values): string {
  // Not a number is a plan sold in months; a cleared weeks box holds NaN.
  if (typeof values.durationInWeeks !== "number") return FREE_OFFERING_HINT;
  const weeks = positive(values.durationInWeeks);
  if (!weeks || !Number.isInteger(weeks)) return "";
  if (!isShortPack(weeks)) return FREE_OFFERING_HINT;
  const minutes = minutesOf(values.sessionDurationInHours);
  const perWeek = positive(values.sessionsPerWeek);
  if (!minutes || !perWeek || !Number.isInteger(perWeek)) return "";
  const sessions =
    planWeeksOf({ durationInWeeks: weeks, durationInMonths: 1 }) * perWeek;
  return Number.isSafeInteger(sessions)
    ? lowest(minPriceForPack(minutes, sessions))
    : "";
}
