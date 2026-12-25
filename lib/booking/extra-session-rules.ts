/** How many free extra sessions a sold class or mentorship may have, and when one may run. Pure, so the door and the screen agree. */
import type { OccurrenceCompletionStatus } from "@prisma/client";

import { eventTimeRefusal } from "./event-time-rules";

/** One extra for this many sold sessions, rounded up. */
export const SOLD_SESSIONS_PER_EXTRA = 4;
/** An extra starts at most this long after a class's last sold session, or a plan's end. */
export const EXTRA_SESSION_WINDOW_DAYS = 14;

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
/** An extra's length goes in steps of this. */
const LENGTH_STEP_MINUTES = 30;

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
 * The allowance, from how many sessions were sold. The next
 * number follows the highest ever used, cancelled ones included, so "Extra 2" always names one session.
 */
export function extraSessionUse(
  sold: number,
  extras: readonly ExtraSessionRow[],
): { allowed: number; used: number; nextOrdinal: number } {
  return {
    allowed: Math.ceil(sold / SOLD_SESSIONS_PER_EXTRA),
    used: extras.filter((extra) => !gaveItsPlaceBack(extra)).length,
    nextOrdinal: Math.max(0, ...extras.map((extra) => extra.ordinal)) + 1,
  };
}

/** What the 14 days count from, in words. */
export const EXTRA_WINDOW_FROM = {
  class: "the class's last session",
  mentorship: "the plan ends",
} as const;

/** The last instant an extra may start. */
export const latestExtraStart = (soldEndsAt: Date): Date =>
  new Date(soldEndsAt.getTime() + EXTRA_SESSION_WINDOW_DAYS * DAY_MS);

/** Why an extra can't start then, in words; null when it can. */
export function extraSessionTimeRefusal(args: {
  startsAt: Date;
  kind: "class" | "mentorship";
  soldEndsAt: Date;
  now: Date;
}): string | null {
  const { startsAt, kind, soldEndsAt, now } = args;
  const refusal = eventTimeRefusal(startsAt, "retime", now);
  if (refusal) return refusal.message;
  return startsAt > latestExtraStart(soldEndsAt)
    ? `An extra session can start at most ${EXTRA_SESSION_WINDOW_DAYS} days after ${EXTRA_WINDOW_FROM[kind]}.`
    : null;
}

/** The length most of the sold sessions have, the longer of two equally common ones: the most an extra may last. */
export function usualSessionMinutes(
  sessions: readonly { startsAt: Date; endsAt: Date }[],
): number {
  const seen = new Map<number, number>();
  for (const { startsAt, endsAt } of sessions) {
    const minutes = (endsAt.getTime() - startsAt.getTime()) / MINUTE_MS;
    seen.set(minutes, (seen.get(minutes) ?? 0) + 1);
  }
  const [usual] = [...seen].sort((a, b) => b[1] - a[1] || b[0] - a[0]);
  return usual?.[0] ?? 0;
}

/** The lengths an extra may have, shortest first. */
export const extraLengthChoices = (longestMinutes: number): number[] =>
  Array.from(
    { length: Math.floor(longestMinutes / LENGTH_STEP_MINUTES) },
    (_, i) => (i + 1) * LENGTH_STEP_MINUTES,
  );

/** Why an extra can't be that long, in words; null when it can. */
export function extraSessionLengthRefusal(
  minutes: number,
  longestMinutes: number,
): string | null {
  if (minutes <= 0 || minutes % LENGTH_STEP_MINUTES !== 0) {
    return "Choose a length in half-hour steps.";
  }
  return minutes > longestMinutes
    ? `An extra session can be at most ${longestMinutes} minutes, as long as the sold sessions.`
    : null;
}
