/**
 * The price field's opening sentence: the lowest price the save takes at the
 * length and screen share chosen so far, and whether the offering may be free.
 */
import type { PlanScreenShare } from "@prisma/client";

import { planTotalSessions, planWeeksOf } from "@/lib/booking/entitlement";
import { SEATS_THAT_COVER_COSTS } from "@/lib/payments/pricing/floors";
import {
  minPriceForClass,
  minPriceForPack,
  minPriceForSession,
  minPriceForWebinarSeat,
} from "@/lib/payments/pricing/price-bounds";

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

function whole(value: unknown): number | null {
  const n = positive(value);
  return n && Number.isInteger(n) ? n : null;
}

const shareOf = (values: Values): PlanScreenShare =>
  (values.screenShare as PlanScreenShare | undefined) ?? "P720";

const rupees = (paise: number) => `₹${(paise / 100).toLocaleString("en-IN")}`;

const lowest = (paise: number) =>
  `The lowest price for these choices is ${rupees(paise)}.`;

const covers = (kind: "WEBINAR" | "CLASS", values: Values) =>
  `At that price, about ${SEATS_THAT_COVER_COSTS[kind][shareOf(values)]} paid seats cover the running costs.`;

export function sessionPriceLead(values: Values): string {
  const minutes = minutesOf(values.durationInHours);
  return minutes ? lowest(minPriceForSession(minutes, shareOf(values))) : "";
}

export function mentorshipPriceLead(values: Values): string {
  const minutes = minutesOf(values.sessionDurationInHours);
  const perWeek = whole(values.sessionsPerWeek);
  // Not a number is a plan sold in months; a cleared weeks box holds NaN.
  const inWeeks = typeof values.durationInWeeks === "number";
  const length = whole(
    inWeeks ? values.durationInWeeks : values.durationInMonths,
  );
  if (!minutes || !perWeek || !length) return "";
  const sessions =
    planWeeksOf({
      durationInWeeks: inWeeks ? length : null,
      durationInMonths: inWeeks ? 1 : length,
    }) * perWeek;
  return Number.isSafeInteger(sessions)
    ? lowest(minPriceForPack(minutes, sessions, shareOf(values)))
    : "";
}

export function webinarPriceLead(values: Values): string {
  const minutes = minutesOf(values.durationInHours);
  if (!minutes) return "Use ₹0 for a free webinar.";
  const floor = minPriceForWebinarSeat(minutes, shareOf(values));
  return `Use ₹0 for a free webinar, or ${rupees(floor)} or more. ${covers("WEBINAR", values)}`;
}

export function classPriceLead(values: Values): string {
  const minutes = minutesOf(values.sessionDurationInHours);
  const sessionsPerWeek = whole(values.sessionsPerWeek);
  const durationInMonths = whole(values.durationInMonths);
  if (!minutes || !sessionsPerWeek || !durationInMonths) return "";
  const lessons = planTotalSessions({ sessionsPerWeek, durationInMonths });
  return `${lowest(minPriceForClass(minutes, lessons, shareOf(values)))} ${covers("CLASS", values)}`;
}
