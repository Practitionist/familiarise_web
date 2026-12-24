import { rescheduleReleasable } from "@/lib/booking/reschedule-proposals";

type MovableKind = "WEBINAR" | "CLASS" | "TRIAL";

/** Why a move is greyed, in place of a button that disappears. */
const TOO_LATE: Record<MovableKind, string> = {
  WEBINAR: "Starts in less than 24 hours. Cancel it instead.",
  TRIAL: "Starts in less than 24 hours. Cancel it instead.",
  CLASS:
    "Every session left starts in less than 24 hours. Cancel one and schedule a make-up instead.",
};

/**
 * Whether the kinds that need 24 hours' notice can move: yes, no with the
 * reason, or null when no confirmed session is ahead to move.
 */
export function moveState(
  kind: MovableKind,
  sessions: Parameters<typeof rescheduleReleasable>[0],
  now: Date,
): { blockedBecause: string | null } | null {
  if (rescheduleReleasable(sessions, now)) return { blockedBecause: null };
  return rescheduleReleasable(sessions, now, { agreedShortNotice: true })
    ? { blockedBecause: TOO_LATE[kind] }
    : null;
}
