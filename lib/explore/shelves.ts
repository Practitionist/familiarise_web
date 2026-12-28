/** One or two cards in a row of their own read as an empty shop. */
const ROW_MINIMUM = 3;
/** A moving row repeats its cards, so with fewer a visitor sees the same face twice at once. */
const MOVING_MINIMUM = 8;
/** With fewer listings, "top rated", "recent" and "new" would all repeat the list below them. */
const SHELVES_FROM = 12;
/** A smaller total says "nobody is here" louder than no total at all. */
const COUNT_MINIMUM = 10;

export type RowLayout = "none" | "still" | "moving";

/** How a row of cards shows itself with this many cards. */
export function rowLayout(count: number): RowLayout {
  if (count < ROW_MINIMUM) return "none";
  return count < MOVING_MINIMUM ? "still" : "moving";
}

/** Whether a directory of this size needs shelves above its list. */
export function showsShelves(total: number): boolean {
  return total >= SHELVES_FROM;
}

/** The hero figures worth saying out loud. A rating has its own review minimum. */
export function countsWorthShowing<T extends { key: string; value: number }>(
  stats: readonly T[],
): T[] {
  return stats.filter((s) => s.key === "rating" || s.value >= COUNT_MINIMUM);
}
