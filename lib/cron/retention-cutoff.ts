/** Calendar years in UTC, so a statutory minimum never loses its leap days. */
export function yearsBefore(now: number, years: number): Date {
  const cutoff = new Date(now);
  cutoff.setUTCFullYear(cutoff.getUTCFullYear() - years);
  return cutoff;
}

/** Whole days of 24 hours before `now`, for windows counted in days. */
export function daysBefore(now: Date, days: number): Date {
  return new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
}
