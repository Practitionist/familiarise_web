/** Whole-hour UTC starts the seeded weekday windows pick from. */
export const SEED_BUSINESS_HOURS = [9, 10, 11, 14, 15, 16, 17] as const;

/** Some windows run 2 or 4 hours, so longer plans are bookable. */
export const SEED_WINDOW_MINUTES = [60, 60, 120, 240] as const;

const DAY_MINUTES = 24 * 60;
const GRID_MINUTES = 30;

/** One seeded weekly row's UTC minutes; its `startDay` is the weekday it is seeded on. */
export interface SeedWeekdayWindow {
  startTimeUtc: number;
  endTimeUtc: number;
}

/**
 * One weekday's rows from its UTC start minutes, each cut at the next start,
 * the UTC day's end and the consultant's local midnight: the row's weekday is
 * its local day, so a row that ran past local midnight would overlap the next
 * day's rows on the local week.
 */
export function seedWeekdayWindows(
  startsUtc: readonly number[],
  offsetMinutes: number,
  pickMinutes: () => number,
): SeedWeekdayWindow[] {
  const starts = [...startsUtc].sort((a, b) => a - b);
  return starts.flatMap((startMinutes, index) => {
    const localStart =
      (((startMinutes + offsetMinutes) % DAY_MINUTES) + DAY_MINUTES) %
      DAY_MINUTES;
    // Whole grid steps only: a :15 or :45 zone's local midnight is off the grid.
    const toLocalMidnight =
      Math.floor((DAY_MINUTES - localStart) / GRID_MINUTES) * GRID_MINUTES;
    const length = Math.min(
      pickMinutes(),
      (starts[index + 1] ?? DAY_MINUTES) - startMinutes,
      toLocalMidnight,
    );
    return length > 0
      ? [{ startTimeUtc: startMinutes, endTimeUtc: startMinutes + length }]
      : [];
  });
}
