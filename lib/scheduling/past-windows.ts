import type { Prisma } from "@prisma/client";

/** A custom window has ended once its end is not after `now`; an instant comparison, so no time zone. */
export function hasCustomWindowEnded(
  window: { endsAt: Date },
  now: Date,
): boolean {
  return window.endsAt.getTime() <= now.getTime();
}

/** The Prisma filter for custom windows that have not ended. */
export function liveCustomWindowWhere(now: Date) {
  return {
    endsAt: { gt: now },
  } satisfies Prisma.AvailabilityWindowCustomWhereInput;
}

/**
 * A stored custom window stays until the next save, so a save can carry one
 * that has ended since the page loaded. An unchanged ended window is history
 * and is dropped; a new one reaches the validator, which refuses it as PAST.
 */
export function dropUnchangedPastWindows<
  T extends { startsAt: Date; endsAt: Date },
>(
  incoming: readonly T[],
  existing: readonly { startsAt: Date; endsAt: Date }[],
  now = new Date(),
): T[] {
  const known = new Set(
    existing.map((w) => `${w.startsAt.getTime()}|${w.endsAt.getTime()}`),
  );
  return incoming.filter(
    (w) =>
      !hasCustomWindowEnded(w, now) ||
      !known.has(`${w.startsAt.getTime()}|${w.endsAt.getTime()}`),
  );
}
