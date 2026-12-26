import type { CurrencyTotal } from "@/lib/data/org-workspace";
import { formatCurrencyAmountDroppingZeroFraction } from "@/utils/formatting";

/** "₹1,200 · $40" — one figure per currency, never a mixed sum (#1527). */
export function formatCurrencyTotals(totals: CurrencyTotal[]): string {
  // No active organisation, so no currency to name: a dash, never an assumed ₹.
  if (totals.length === 0) return "—";
  return totals
    .map((t) => formatCurrencyAmountDroppingZeroFraction(t.paise, t.currency))
    .join(" · ");
}
