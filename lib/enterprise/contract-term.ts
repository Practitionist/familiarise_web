/** How long a renewed contract runs. Pure, so the renewal page offers what the server writes. */
import {
  addIstMonths,
  istDayOfMonth,
  istMonthKey,
} from "@/lib/compliance/ist-period";
import { chainAnchorDay } from "@/lib/enterprise/cycle-engine";

const DAY_MS = 24 * 60 * 60 * 1000;

const isMonthEnd = (at: Date) =>
  istDayOfMonth(new Date(at.getTime() + DAY_MS)) === 1;

/** The IST calendar months from `from` to `to` when the term is exactly that long; else 0. */
function wholeMonths(from: Date, to: Date, anchorDay?: number): number {
  const [fromYear, fromMonth] = istMonthKey(from).split("-").map(Number);
  const [toYear, toMonth] = istMonthKey(to).split("-").map(Number);
  const months = (toYear - fromYear) * 12 + toMonth - fromMonth;
  if (months < 1) return 0;
  // A month's end to a month's end counts, whichever days the two months have.
  const monthEnds =
    isMonthEnd(from) &&
    isMonthEnd(to) &&
    (to.getTime() - from.getTime()) % DAY_MS === 0;
  return monthEnds ||
    addIstMonths(from, months, anchorDay).getTime() === to.getTime()
    ? months
    : 0;
}

/**
 * The start a renewed licence counts its periods from. A term that ended on a short
 * month's last day keeps the day it began on, so a licence of the 31st stays on the 31st.
 */
export const renewedStart = (startsAt: Date, renewedAt: Date): Date =>
  isMonthEnd(renewedAt) && istDayOfMonth(startsAt) > istDayOfMonth(renewedAt)
    ? startsAt
    : renewedAt;

/**
 * The end of one more term after `contract`: as many IST calendar months when it
 * spans whole months, else as many days. `replaced` is the contract it renewed;
 * one renewed early starts before that ends, so its term runs from that end.
 * `licenceStartsAt` is the day its licence counts periods from, which a run of
 * short months hides: a licence of 29 February ends its leap year on the 29th.
 */
export function renewedEnd(
  contract: { effectiveFrom: Date; effectiveTo: Date },
  replaced?: { effectiveFrom: Date; effectiveTo: Date | null } | null,
  licenceStartsAt?: Date | null,
): Date {
  const { effectiveFrom, effectiveTo } = contract;
  const start =
    replaced?.effectiveTo && replaced.effectiveTo > effectiveFrom
      ? replaced.effectiveTo
      : effectiveFrom;
  const months = wholeMonths(
    start,
    effectiveTo,
    replaced ? istDayOfMonth(replaced.effectiveFrom) : undefined,
  );
  const licenceDay = licenceStartsAt ? istDayOfMonth(licenceStartsAt) : 0;
  return months
    ? addIstMonths(
        effectiveTo,
        months,
        Math.max(chainAnchorDay(start, replaced?.effectiveFrom), licenceDay),
      )
    : new Date(
        effectiveTo.getTime() + (effectiveTo.getTime() - start.getTime()),
      );
}
