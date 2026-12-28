/**
 * Days on a program or contract. A term and a person's place start at 00:00
 * India time, so every one of them is read and written as an India date.
 */
import { istDateKey, istDayStartOfKey } from "@/lib/compliance/ist-period";
import { formatInViewerZone } from "@/lib/time/viewer-zone";
import { formatCurrencyAmountDroppingZeroFraction } from "@/utils/formatting";

const INDIA = "Asia/Kolkata";

export const longDay = (iso: string) =>
  formatInViewerZone(iso, INDIA, "d MMMM yyyy");
export const dayAndMonth = (iso: string) =>
  formatInViewerZone(iso, INDIA, "d MMMM");
export const shortDay = (iso: string) =>
  formatInViewerZone(iso, INDIA, "d MMM");

/** The India date (`YYYY-MM-DD`) of a stored instant, for a date field. */
export const dayKey = (iso: string) => istDateKey(new Date(iso));
export const todayKey = () => istDateKey();
export const dayStart = (key: string) => istDayStartOfKey(key);

export function daysUntil(iso: string, now = new Date()): number {
  return Math.ceil((Date.parse(iso) - now.getTime()) / 86_400_000);
}

export const termLabel = (c: {
  effectiveFrom: string;
  effectiveTo: string | null;
}) =>
  c.effectiveTo
    ? `${longDay(c.effectiveFrom)} to ${longDay(c.effectiveTo)}`
    : `From ${longDay(c.effectiveFrom)}`;

export const rupees = (paise: number) =>
  formatCurrencyAmountDroppingZeroFraction(paise, "INR");
