import { openNewDateWindow } from "@/lib/booking/misses";
import { soldSessionCount } from "@/lib/appointments/class-progress";
import { moveState } from "@/lib/appointments/move-state";
import type { ClassSessionRow } from "@/components/appointments/detail/ClassSessionControls";

type MovableSession = ClassSessionRow & { isTentative: boolean };

/** A sold webinar or class its host organisation can move, or why it cannot. */
export type OrgEventMove = { blockedBecause: string | null } & (
  | {
      kind: "WEBINAR";
      webinarId: string;
      sessionMinutes: number;
      /** Set after a confirmed missed webinar: one new date, which is not a move. */
      newDate?: { offerBy: Date; latestStart: Date };
    }
  | {
      kind: "CLASS";
      classId: string;
      schedulingTimezone: string;
      sessionsPerWeek: number;
      liveSeats: number;
      /** Sessions the seats were sold with no date yet, which "Add dates" gives theirs. */
      undated: number;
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
  participants: readonly {
    role: string;
    status: string;
    sessionsSold: readonly number[];
  }[];
  occurrences: readonly MovableSession[];
}

const minutesOf = (s: MovableSession): number =>
  s.endsAt
    ? (new Date(s.endsAt).getTime() - new Date(s.startsAt).getTime()) / 60_000
    : 60;

/**
 * What "Move" does for the organisation that owns the plan. Null for a 1:1, an
 * event nobody has booked, one not on sale, or one with no session ahead, unless its
 * expert missed the webinar and may still set its one new date, or the class still owes dates.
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
  const undated = cls ? soldSessionCount(participants, occurrences).undated : 0;
  if (!state && undated === 0) {
    const newDate = webinar && openNewDateWindow(occurrences, now);
    const missed = newDate && occurrences.find((o) => !o.deletedAt);
    return missed
      ? {
          kind: "WEBINAR",
          webinarId: webinar.id,
          sessionMinutes: minutesOf(missed),
          blockedBecause: null,
          newDate,
        }
      : null;
  }
  if (webinar) {
    const next = occurrences.find(
      (o) => !o.isTentative && !o.deletedAt && new Date(o.startsAt) > now,
    );
    return {
      kind: "WEBINAR",
      webinarId: webinar.id,
      sessionMinutes: next ? minutesOf(next) : 60,
      blockedBecause: null,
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
        undated,
        sessions: [...occurrences],
        ...(state ?? {
          blockedBecause: "No session is ahead to move. Add dates instead.",
        }),
      }
    : null;
}
