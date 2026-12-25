import {
  EXPERT_JOIN_WINDOW_MS,
  getOccurrenceJoinState,
} from "@/lib/appointments/occurrences";
import type { TAppointment } from "@/types/appointment";

import {
  calculateSessionProgress,
  getUpcomingAppointments,
  groupRecurringAppointments,
} from "../../utils/appointmentHelpers";

export interface HomeSession {
  /** The booking's group key, which `?highlight=` on Appointments reads. */
  key: string;
  appointment: TAppointment;
  occurrence: TAppointment["occurrences"][number];
  startsAt: Date;
  endsAt: Date;
  /** The join window is open, before the status guard. */
  joinable: boolean;
  /** Held of total sessions, on a mentorship or class only. */
  progress: { completed: number; total: number } | null;
}

/** Under way or about to start, then ended but still open to rejoin, then later. */
function rank(session: HomeSession, now: Date): number {
  if (!session.joinable) return 2;
  return session.endsAt.getTime() > now.getTime() ? 0 : 1;
}

const byStart = (a: HomeSession, b: HomeSession) =>
  a.startsAt.getTime() - b.startsAt.getTime();

/**
 * One entry per booking: `next` is the one the black panel shows, `later` holds
 * every other booking once, soonest first.
 */
export function homeSessions(
  appointments: TAppointment[],
  now: Date,
): { next: HomeSession | null; later: HomeSession[] } {
  const groups = groupRecurringAppointments(
    getUpcomingAppointments(appointments, now),
  );
  const first = (a: HomeSession, b: HomeSession) =>
    rank(a, now) - rank(b, now) || byStart(a, b);

  const sessions = Object.entries(groups).flatMap(([key, group]) => {
    const recurring = !key.startsWith("single-");
    const progress = recurring ? calculateSessionProgress(group, now) : null;
    const open = group.flatMap((appointment) =>
      (appointment.occurrences ?? []).flatMap((occurrence): HomeSession[] => {
        const state = getOccurrenceJoinState(occurrence, {
          joinWindowMs: EXPERT_JOIN_WINDOW_MS,
          now,
        });
        if (state === "ended" || state === "disabled") return [];
        const startsAt = new Date(occurrence.startsAt);
        return [
          {
            key,
            appointment,
            occurrence,
            startsAt,
            endsAt: new Date(occurrence.endsAt ?? startsAt),
            joinable: state === "joinable",
            progress: progress && {
              completed: progress.completedSessions,
              total: progress.totalSessions,
            },
          },
        ];
      }),
    );
    return open.sort(first).slice(0, 1);
  });

  const next = [...sessions].sort(first)[0] ?? null;
  return { next, later: sessions.filter((s) => s !== next).sort(byStart) };
}
