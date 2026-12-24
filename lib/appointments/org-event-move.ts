import { moveState } from "@/lib/appointments/move-state";
import type { ClassSessionRow } from "@/components/appointments/detail/ClassSessionControls";

type MovableSession = ClassSessionRow & { isTentative: boolean };

/** A sold webinar or class its host organisation can move, or why it cannot. */
export type OrgEventMove = { blockedBecause: string | null } & (
  | { kind: "WEBINAR"; webinarId: string; sessionMinutes: number }
  | {
      kind: "CLASS";
      classId: string;
      schedulingTimezone: string;
      sessionsPerWeek: number;
      liveSeats: number;
      sessions: MovableSession[];
    }
);

interface EventBooking {
  webinar: { id: string; status: string } | null;
  class: {
    id: string;
    status: string;
    schedulingTimezone: string;
    classPlan: { sessionsPerWeek: number } | null;
  } | null;
  participants: readonly { role: string }[];
  occurrences: readonly MovableSession[];
}

/**
 * What "Move" does for the organisation that owns the plan. Null for a 1:1, an
 * event nobody has booked, one not on sale, or one with no session ahead.
 */
export function orgEventMove(
  { webinar, class: cls, participants, occurrences }: EventBooking,
  now: Date,
): OrgEventMove | null {
  const event = webinar ?? cls;
  const liveSeats = participants.filter((p) => p.role === "LEARNER").length;
  if (event?.status !== "SCHEDULED" || liveSeats === 0) return null;
  const state = moveState(
    webinar ? "WEBINAR" : "CLASS",
    occurrences.map((o) => ({ ...o, startsAt: new Date(o.startsAt) })),
    now,
  );
  if (!state) return null;
  if (webinar) {
    const next = occurrences.find(
      (o) => !o.isTentative && !o.deletedAt && new Date(o.startsAt) > now,
    );
    const minutes = next?.endsAt
      ? (new Date(next.endsAt).getTime() - new Date(next.startsAt).getTime()) /
        60_000
      : 60;
    return {
      kind: "WEBINAR",
      webinarId: webinar.id,
      sessionMinutes: minutes,
      ...state,
    };
  }
  return cls
    ? {
        kind: "CLASS",
        classId: cls.id,
        schedulingTimezone: cls.schedulingTimezone,
        sessionsPerWeek: cls.classPlan?.sessionsPerWeek ?? 1,
        liveSeats,
        sessions: [...occurrences],
        ...state,
      }
    : null;
}
