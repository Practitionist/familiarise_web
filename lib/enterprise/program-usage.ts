/**
 * A person's use split at what the program gives them. A meter shows only what
 * is within it; anything past is named separately as extra. `each` is in the
 * same unit as `used` (sessions, or paise), and null means no limit.
 */
export function splitUse(used: number, each: number | null | undefined) {
  const extra =
    each === null || each === undefined ? 0 : Math.max(0, used - each);
  return { included: used - extra, extra };
}
