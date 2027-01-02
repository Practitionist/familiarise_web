import { RESCHEDULE_LEAD_TIME_MS } from "@/lib/booking/lead-time";
import {
  earliestWeekSessions,
  type PlanWeekInput,
} from "@/lib/booking/release-weeks";

interface OrgSession {
  id: string;
  startsAt: Date | string;
}

/** What an organisation's "Reschedule" gives up, or why it cannot. */
export interface OrgRescheduleTarget {
  sessions: { id: string; startsAt: Date }[];
  blockedBecause: string | null;
}

/**
 * The sessions the reschedule route takes from an organisation, which names no
 * new time: none inside 24 hours, and of a mentorship one plan week only.
 */
export function orgRescheduleTarget(
  live: readonly OrgSession[],
  plan: PlanWeekInput | null,
  now: Date,
  moveOpen = false,
): OrgRescheduleTarget {
  if (moveOpen) {
    return {
      sessions: [],
      blockedBecause:
        "Someone already asked to move this booking. That request has to end first.",
    };
  }
  const movable = live
    .map((s) => ({ id: s.id, startTime: new Date(s.startsAt) }))
    .filter(
      (s) => s.startTime.getTime() > now.getTime() + RESCHEDULE_LEAD_TIME_MS,
    );
  const ahead = live.some((s) => new Date(s.startsAt) > now);
  // A consultation moves whole, so a session inside the notice holds it.
  const blocked = plan
    ? movable.length === 0
    : movable.length < live.length || movable.length === 0;
  if (blocked) {
    return {
      sessions: [],
      blockedBecause: ahead
        ? "Starts in less than 24 hours, so it can't be moved."
        : "No session is left to move.",
    };
  }
  const chosen = plan ? earliestWeekSessions(plan, movable) : movable;
  return {
    sessions: chosen.map((s) => ({ id: s.id, startsAt: s.startTime })),
    blockedBecause: null,
  };
}
