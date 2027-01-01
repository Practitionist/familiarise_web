import { moveHasLapsed } from "@/lib/appointments/lapsed-move";
import { isReleasedForReschedule } from "@/utils/scheduling-engine/types";

/** The part of an open reschedule request that says which sessions it would move, and until when. */
export type OpenMove = {
  expiresAt: Date | string;
  releasedOccurrenceIds?: readonly string[] | null;
};

type SessionRow = {
  id?: string | null;
  isTentative?: boolean | null;
  completionStatus?: string | null;
  deletedAt?: Date | string | null;
};

/**
 * A session the open move would replace. It keeps its time, booked as it was,
 * until the move is accepted; a build before that rule stored it as released.
 */
export function isSessionOnTheMove(
  row: SessionRow,
  move: OpenMove | null | undefined,
  now: Date = new Date(),
): boolean {
  if (isReleasedForReschedule(row)) return true;
  return (
    !!move &&
    !moveHasLapsed(move.expiresAt, now) &&
    !!row.id &&
    row.completionStatus === "SCHEDULED" &&
    !row.deletedAt &&
    !!move.releasedOccurrenceIds?.includes(row.id)
  );
}

/**
 * The booking as whoever places the new time reads it: the sessions on the
 * move count as given up, so the new times replace them. Nothing is stored.
 */
export function withMovingSessionsGivenUp<
  A extends {
    occurrences?: readonly SessionRow[] | null;
    rescheduleRequests?: readonly OpenMove[] | null;
  },
>(appointment: A, now: Date = new Date()): A {
  const move = appointment.rescheduleRequests?.[0];
  if (!move || !appointment.occurrences) return appointment;
  return {
    ...appointment,
    occurrences: appointment.occurrences.map((row) =>
      isSessionOnTheMove(row, move, now)
        ? { ...row, isTentative: true, completionStatus: "RESCHEDULED" }
        : row,
    ),
  };
}
