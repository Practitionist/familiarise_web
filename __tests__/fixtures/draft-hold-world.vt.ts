/**
 * A host's webinar or class with its sessions, as nested rows, and a client
 * that answers the occupancy readers' reads by their own `where` (`mem-db`),
 * so a suite proves what a reader's real query sees.
 */
import { vi } from "vitest";
import { matchesWhere, type Row, type Where } from "./mem-db.vt";

export const HOST = { profileId: "host-profile", userId: "host-user" };
export const COHOST = { profileId: "cohost-profile", userId: "cohost-user" };

/** The clock the suites read occupancy at. */
export const NOW = new Date("2030-06-10T08:00:00.000Z");
/** Wed 12 Jun 2030, 10:00 to 11:00 UTC: the hour the event's session holds. */
export const SESSION = {
  startsAt: new Date("2030-06-12T10:00:00.000Z"),
  endsAt: new Date("2030-06-12T11:00:00.000Z"),
};
/** The session's two half-hour starts, as the allocator and validator take picks. */
export const SESSION_ATOMS = [
  SESSION.startsAt,
  new Date(SESSION.startsAt.getTime() + 30 * 60 * 1000),
];

export interface EventAppointmentOptions {
  id?: string;
  kind?: "class" | "webinar";
  status?: "DRAFT" | "SCHEDULED" | "CANCELLED";
  title?: string;
  /** One row per session; each defaults to a confirmed, live row at `SESSION`. */
  sessions?: Row[];
  /** Profiles holding an ACCEPTED co-host seat on the plan. */
  cohostProfileIds?: string[];
  /** Who owns the plan and hosts its sessions; `HOST` unless said. */
  host?: { profileId: string; userId: string };
}

/** The appointment of the host's event, each occurrence pointing back at it as Prisma's relation filter reads it. */
export function eventAppointment(options: EventAppointmentOptions = {}): Row {
  const {
    id = "event-appointment",
    kind = "class",
    status = "DRAFT",
    title = "Spanish B1",
    sessions = [{}],
    cohostProfileIds = [],
    host = HOST,
  } = options;
  const plan = {
    title,
    expertProfileId: host.profileId,
    collaborators: cohostProfileIds.map((expertProfileId) => ({
      expertProfileId,
      status: "ACCEPTED",
    })),
  };
  const appointment: Row = {
    id,
    appointmentType: kind === "class" ? "CLASS" : "WEBINAR",
    deletedAt: null,
    consultation: null,
    mentorship: null,
    trial: null,
    webinar:
      kind === "webinar"
        ? { id: `${id}-event`, status, webinarPlan: plan }
        : null,
    class:
      kind === "class" ? { id: `${id}-event`, status, classPlan: plan } : null,
    webinarId: kind === "webinar" ? `${id}-event` : null,
    classId: kind === "class" ? `${id}-event` : null,
    participants: [
      {
        userId: host.userId,
        role: "EXPERT",
        status: "CONFIRMED",
        payment: null,
      },
    ],
    payments: [],
    rescheduleRequests: [],
    _count: { rescheduleRequests: 0, occurrences: 0 },
  };
  appointment.occurrences = sessions.map((session, index) => ({
    id: `${id}-session-${index + 1}`,
    appointmentId: id,
    appointment,
    expertProfileId: host.profileId,
    ...SESSION,
    isTentative: false,
    deletedAt: null,
    hostCancelledAt: null,
    completionStatus: "SCHEDULED",
    ...session,
  }));
  return appointment;
}

interface ReadArgs {
  where?: Where;
  select?: { occurrences?: { where?: Where } };
  include?: { occurrences?: { where?: Where } };
}

const sessionsOf = (appointment: Row): Row[] =>
  Array.isArray(appointment.occurrences) ? appointment.occurrences : [];

/**
 * The reads the occupancy readers make over `appointments`: an appointment
 * read returns only the sessions its nested `where` keeps, as Prisma does.
 */
export function occupancyDb(
  appointments: Row[],
  profiles: readonly { profileId: string; userId: string }[] = [HOST, COHOST],
) {
  const narrowed = (appointment: Row, args: ReadArgs): Row => {
    const nested =
      args.select?.occurrences?.where ?? args.include?.occurrences?.where;
    return {
      ...appointment,
      occurrences: sessionsOf(appointment).filter((session) =>
        matchesWhere(session, nested),
      ),
    };
  };
  const appointmentsFor = (args: ReadArgs = {}) =>
    appointments
      .filter((appointment) => matchesWhere(appointment, args.where))
      .map((appointment) => narrowed(appointment, args));
  const sessionsFor = (args: ReadArgs = {}) =>
    appointments
      .flatMap(sessionsOf)
      .filter((session) => matchesWhere(session, args.where));
  return {
    appointment: {
      findMany: vi.fn(async (args?: ReadArgs) => appointmentsFor(args)),
      findFirst: vi.fn(
        async (args?: ReadArgs) => appointmentsFor(args)[0] ?? null,
      ),
    },
    appointmentOccurrence: {
      findMany: vi.fn(async (args?: ReadArgs) => sessionsFor(args)),
      findFirst: vi.fn(async (args?: ReadArgs) => sessionsFor(args)[0] ?? null),
    },
    expertProfile: {
      findUnique: vi.fn(async (args: { where: { userId?: string } }) => {
        const found = profiles.find((p) => p.userId === args.where.userId);
        return found ? { id: found.profileId } : null;
      }),
    },
  };
}
