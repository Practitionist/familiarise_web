import { storedSessionNumbers } from "@/lib/appointments/stored-session-numbers";

export type SessionStatus = "Upcoming" | "Completed" | "Happening Now";

export interface SessionInfo {
  /** The session's stored number, the one checkout, materials and recordings name. */
  sessionNumber: number;
  /** The session replaces a missed one and carries its number. */
  makeUp: boolean;
  appointmentId: string;
  sessionStart: Date;
  sessionEnd: Date;
  status: SessionStatus;
}

type OptionalInstant = string | Date | null;

/**
 * One session row per occurrence of the class's wrapper (#1554), in start
 * order, each with its stored session number.
 */
interface AppointmentSlot {
  id: string;
  ordinal: number;
  startsAt: string | Date;
  endsAt: string | Date;
  completionStatus: string | null;
  hostCancelledAt?: OptionalInstant;
  voidedAt?: OptionalInstant;
  deletedAt?: OptionalInstant;
}

interface AppointmentWithSlots {
  id: string;
  occurrences: AppointmentSlot[];
}

export function buildSessionsFromAppointment(
  appointment: AppointmentWithSlots | null | undefined,
): SessionInfo[] {
  const now = new Date();
  if (!appointment) return [];

  const numbers = storedSessionNumbers(appointment.occurrences);
  const sorted = [...appointment.occurrences]
    .filter(
      (o) =>
        !o.deletedAt &&
        o.completionStatus !== "CANCELLED" &&
        o.completionStatus !== "RESCHEDULED",
    )
    .sort(
      (a, b) => new Date(a.startsAt).getTime() - new Date(b.startsAt).getTime(),
    );

  return sorted.map((occurrence) => {
    const sessionStart = new Date(occurrence.startsAt);
    const sessionEnd = new Date(occurrence.endsAt);

    let status: SessionStatus = "Upcoming";
    if (now > sessionEnd) status = "Completed";
    else if (now >= sessionStart && now < sessionEnd) status = "Happening Now";

    return {
      sessionNumber: occurrence.ordinal,
      makeUp: numbers.get(occurrence.id)?.makeUp ?? false,
      appointmentId: appointment.id,
      sessionStart,
      sessionEnd,
      status,
    };
  });
}
