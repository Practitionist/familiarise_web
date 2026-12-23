/** How many free extra sessions a sold class may have, and when one may run. Pure, so the door and the screen agree. */
import type { OccurrenceCompletionStatus } from "@prisma/client";

import { eventTimeRefusal } from "./event-time-rules";

/** One extra for this many sold sessions, rounded up. */
export const SOLD_SESSIONS_PER_EXTRA = 4;
/** An extra starts at most this long after the last sold session ends. */
export const EXTRA_SESSION_WINDOW_DAYS = 14;

const DAY_MS = 86_400_000;

/** One extra's session; a cancelled one carries the instant of its cancel in `deletedAt`. */
export interface ExtraSessionRow {
  ordinal: number;
  startsAt: Date;
  completionStatus: OccurrenceCompletionStatus;
  deletedAt: Date | null;
}

/** Only a cancel before the start gives the place back; an extra that started, or that the host missed, stays used. */
const gaveItsPlaceBack = (extra: ExtraSessionRow): boolean =>
  extra.completionStatus === "CANCELLED" &&
  extra.deletedAt !== null &&
  extra.deletedAt < extra.startsAt;

/**
 * The class's allowance, from the numbers its sold sessions carry, missed ones and make-ups counted once. The next
 * number follows the highest ever used, cancelled ones included, so "Extra 2" always names one session.
 */
export function extraSessionUse(
  soldNumbers: readonly number[],
  extras: readonly ExtraSessionRow[],
): { allowed: number; used: number; nextOrdinal: number } {
  return {
    allowed: Math.ceil(new Set(soldNumbers).size / SOLD_SESSIONS_PER_EXTRA),
    used: extras.filter((extra) => !gaveItsPlaceBack(extra)).length,
    nextOrdinal: Math.max(0, ...extras.map((extra) => extra.ordinal)) + 1,
  };
}

/** Why an extra can't start then, in words; null when it can. */
export function extraSessionTimeRefusal(args: {
  startsAt: Date;
  lastSoldEndsAt: Date;
  now: Date;
}): string | null {
  const { startsAt, lastSoldEndsAt, now } = args;
  const refusal = eventTimeRefusal(startsAt, "retime", now);
  if (refusal) return refusal.message;
  const latest = lastSoldEndsAt.getTime() + EXTRA_SESSION_WINDOW_DAYS * DAY_MS;
  return startsAt.getTime() > latest
    ? `An extra session can start at most ${EXTRA_SESSION_WINDOW_DAYS} days after the class's last session.`
    : null;
}
