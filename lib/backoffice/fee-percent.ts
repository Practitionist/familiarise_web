/**
 * A fee as an operator reads and types it: a percentage. It is stored and
 * submitted in basis points, and converts both ways without float maths.
 */

import { paiseToRupees, rupeesToPaise } from "@/lib/backoffice/rupees";

/**
 * Basis points as a percentage with no trailing zeros: 1250 is "12.5%", 1500
 * is "15%". Hundredths of a percent print exactly as paise do in rupees.
 */
export function bpsAsPercent(bps: number): string {
  return `${bpsAsPercentInput(bps)}%`;
}

/** Basis points as the number a percentage field holds: 1250 is "12.5". `percentToBps` reads it back exactly. */
export function bpsAsPercentInput(bps: number): string {
  return paiseToRupees(bps);
}

/**
 * A typed percentage as whole basis points: "12.5" is 1250. A third decimal
 * place is finer than a basis point, so it answers null instead of rounding.
 */
export function percentToBps(input: string): number | null {
  return rupeesToPaise(input);
}
