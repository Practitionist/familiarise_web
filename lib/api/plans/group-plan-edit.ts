/** The price, screen-share and minimum-group rules a webinar or class plan save must meet. */
import { NextResponse } from "next/server";

import { editedTerms } from "@/lib/api/plans/plan-edit-guard";
import {
  assertPlanPriceWithinBounds,
  type PlanPriceInput,
} from "@/lib/payments/pricing/price-bounds";

/** 400 when the host's minimum group is larger than the event holds; null otherwise. */
export function minSeatsRefusal(
  minSeats: number | null | undefined,
  capacity: number,
): NextResponse | null {
  if (!minSeats || minSeats <= capacity) return null;
  return NextResponse.json(
    {
      error: `The minimum group can't be larger than the ${capacity} people this event holds.`,
      code: "MIN_SEATS_ABOVE_CAPACITY",
    },
    { status: 400 },
  );
}

/**
 * Holds an edit to the price minimum when it changes the price, the length or
 * the screen share, or publishes a draft. Any other edit of an older plan saves.
 */
export function assertGroupEditPrice<T extends PlanPriceInput>(
  stored: T,
  edited: { [K in keyof T]?: T[K] },
  publishing: boolean,
): void {
  const { terms, changed } = editedTerms(stored, edited);
  if (changed || publishing) assertPlanPriceWithinBounds(terms);
}
