const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const MINUTES_PER_DAY = 24 * 60;

/** A count as an operator reads it: "1,24,500". */
export const countLabel = (value: number) => value.toLocaleString("en-IN");

/** "92% (184 of 200)"; null when nothing was counted, so no screen prints "0%" for an empty set. */
export function rateLabel(met: number, of: number): string | null {
  if (of <= 0) return null;
  return `${Math.round((met / of) * 100)}% (${countLabel(met)} of ${countLabel(of)})`;
}

/** Two units joined, the smaller dropped when it is zero: "1 h 40 min", "2 h". */
function twoUnits(
  large: number,
  largeUnit: string,
  small: number,
  smallUnit: string,
): string {
  const head = `${large} ${largeUnit}`;
  return small > 0 ? `${head} ${small} ${smallUnit}` : head;
}

/** A length of time in words: "under 1 min", "45 min", "1 h 40 min", "2 d 3 h". */
export function durationWords(ms: number): string {
  const minutes = Math.round(ms / MINUTE_MS);
  if (minutes < 1) return "under 1 min";
  if (minutes < 60) return `${minutes} min`;
  if (minutes < MINUTES_PER_DAY) {
    return twoUnits(Math.floor(minutes / 60), "h", minutes % 60, "min");
  }
  const hours = Math.round(ms / HOUR_MS);
  return twoUnits(Math.floor(hours / 24), "d", hours % 24, "h");
}
