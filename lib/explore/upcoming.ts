import type { UpcomingProgram } from "@/lib/data/upcoming-programs";

/** The most rows "Coming up" lists for one tab. */
export const COMING_UP_ROWS = 24;

const WEEKDAY = new Intl.DateTimeFormat("en-US", {
  weekday: "short",
  timeZone: "Asia/Kolkata",
});

export const isWeekend = (iso: string) =>
  ["Sat", "Sun"].includes(WEEKDAY.format(new Date(iso)));

/**
 * The part of a soonest-first list that "Starting soon" needs: the soonest
 * `limit` of each kind on weekdays and at weekends. Any of its filters then
 * finds its own soonest `limit` rows, and the page carries no more than that.
 */
export function soonestForFilters(
  programs: readonly UpcomingProgram[],
  limit: number,
): UpcomingProgram[] {
  const seen = new Map<string, number>();
  return programs.filter((program) => {
    const group = `${program.type} ${isWeekend(program.startsAt)}`;
    const count = (seen.get(group) ?? 0) + 1;
    seen.set(group, count);
    return count <= limit;
  });
}

/** Each plan's next run: the soonest with a seat left, or the soonest when all are full. */
export function nextRunByPlan(
  programs: readonly UpcomingProgram[],
): Map<string, UpcomingProgram> {
  const byPlan = new Map<string, UpcomingProgram>();
  for (const run of programs) {
    const known = byPlan.get(run.href);
    if (!known || (known.seatsLeft === 0 && run.seatsLeft > 0)) {
      byPlan.set(run.href, run);
    }
  }
  return byPlan;
}
