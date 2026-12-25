import type { MeetingSlot } from "@/lib/meeting";
import { byStart, nextFirst } from "@/components/dashboard/home/order";
import {
  LEARNER_JOIN_WINDOW_MS,
  getOccurrenceJoinState,
  liveOccurrencesOf,
} from "@/lib/appointments/occurrences";
import { isConfirmedStatus, isInactiveStatus } from "@/lib/appointments/status";

import { selectNextUp, type ProcessedEvent } from "./event-processor";

export interface LearnerSession {
  key: string;
  event: ProcessedEvent;
  startsAt: Date;
  endsAt: Date;
  /** The join window is open, before the status guard. */
  joinable: boolean;
  /** The occurrence Join opens. */
  slot?: MeetingSlot;
}

/** The statuses under which a session may be joined. */
export function isBooked(event: ProcessedEvent): boolean {
  if (isInactiveStatus(event.status)) return false;
  return event.type === "webinar" || event.type === "class"
    ? event.bookingStatus === "CONFIRMED"
    : isConfirmedStatus(event.status);
}

function toSession(event: ProcessedEvent, now: Date): LearnerSession | null {
  if (!event.startsAt) return null;
  const key = `${event.type}-${event.id}`;
  const state =
    event.joinableOccurrence &&
    getOccurrenceJoinState(event.joinableOccurrence, {
      joinWindowMs: LEARNER_JOIN_WINDOW_MS,
      now,
    });
  if (state === "ended") {
    // The host closed this call; the booking is listed at its following session.
    const later = liveOccurrencesOf(event.slots).find((s) => s.startsAt > now);
    return later
      ? {
          key,
          event,
          startsAt: later.startsAt,
          endsAt: later.endsAt,
          joinable:
            getOccurrenceJoinState(later, {
              joinWindowMs: LEARNER_JOIN_WINDOW_MS,
              now,
            }) === "joinable",
          slot: later,
        }
      : null;
  }
  return {
    key,
    event,
    startsAt: event.startsAt,
    endsAt: event.endsAt ?? event.startsAt,
    joinable: state === "joinable",
    slot: event.joinableSlot,
  };
}

/**
 * One entry per booking: `next` is the one the black panel shows, `later` the
 * rest, soonest first. A booking still to be paid is a "Needs you" row instead.
 */
export function learnerSessions(
  upcoming: ProcessedEvent[],
  now: Date,
): { next: LearnerSession | null; later: LearnerSession[] } {
  const sessions = selectNextUp(upcoming, upcoming.length)
    .filter((event) => event.needsActionReason !== "PAY_NOW")
    .flatMap((event) => toSession(event, now) ?? []);
  const next = [...sessions].sort(nextFirst(now))[0] ?? null;
  return { next, later: sessions.filter((s) => s !== next).sort(byStart) };
}
