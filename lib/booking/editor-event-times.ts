/**
 * The times a host gives a webinar or class in the plan editor. A draft holds
 * them as a published event does, so they are checked before they are written
 * and a refusal names the time and who is busy.
 */
import { storeClassPromise } from "@/lib/booking/class-promise";
import type { Prisma } from "@prisma/client";

import {
  buildOccurrence,
  liveOccurrenceWhere,
} from "@/lib/appointments/occurrences";
import {
  assertCollaboratorsAvailableForWindows,
  assertExpertAvailableForWindows,
  cohostHoursSentence,
  CollaboratorUnavailableError,
  type CollaboratorWindow,
  ExpertScheduleConflictError,
  findWindowOutsideCohostHours,
} from "@/lib/collaborators/availability";
import {
  ScheduleLockedError,
  SESSION_ALREADY_HELD_MESSAGE,
} from "@/lib/events/schedule-lock";
import { IllegalTransitionError } from "@/lib/enterprise/transitions";
import type { Tx } from "@/lib/prisma";
import {
  formatForViewer,
  resolveViewerZone,
  type ViewerZone,
} from "@/lib/time/viewer-zone";

import { BookingRuleError } from "./booking-rule-error";
import { liveLearnerSeat, recordParticipants } from "./participants";

interface EditorTimes {
  planType: "WEBINAR" | "CLASS";
  planId: string;
  /** `namedAs` when the reader is not the host: an organisation's manager picking for its expert. */
  host: { profileId: string; userId?: string; namedAs?: string };
  windows: CollaboratorWindow[];
  /** The event's own booking, whose sessions are being replaced. */
  appointmentId?: string | null;
}

/**
 * Refuses unless the host and every accepted co-host are free at each window
 * and each co-host has published it. The host may run outside their own hours.
 */
export async function assertEditorTimesFree(
  tx: Tx,
  { planType, planId, host, windows, appointmentId }: EditorTimes,
): Promise<void> {
  const excludeAppointmentIds = appointmentId ? [appointmentId] : [];
  try {
    await assertExpertAvailableForWindows(tx, {
      expertProfileId: host.profileId,
      expertUserId: host.userId,
      windows,
      excludeAppointmentIds,
    });
    await assertCollaboratorsAvailableForWindows(tx, {
      planType,
      planId,
      windows,
      excludeAppointmentIds,
    });
  } catch (error) {
    throw (await busyRefusal(tx, host, error)) ?? error;
  }
  const closed = await findWindowOutsideCohostHours(tx, {
    planType,
    planId,
    windows,
  });
  if (closed) {
    throw new BookingRuleError(
      "COHOST_OUTSIDE_HOURS",
      cohostHoursSentence(closed, await hostZone(tx, host)),
    );
  }
}

/** The host's zone, named in the sentence when the reader is someone else. */
async function hostZone(
  tx: Tx,
  { profileId, namedAs }: EditorTimes["host"],
): Promise<ViewerZone> {
  const profile = await tx.expertProfile.findUnique({
    where: { id: profileId },
    select: { user: { select: { timezone: true } } },
  });
  const saved = profile?.user.timezone;
  const zone = resolveViewerZone({ userTimezone: saved });
  return { zone, own: !namedAs && zone === saved };
}

/** A calendar conflict as the editor says it, or null for any other error. */
async function busyRefusal(
  tx: Tx,
  host: EditorTimes["host"],
  error: unknown,
): Promise<BookingRuleError | null> {
  const cohosts = error instanceof CollaboratorUnavailableError;
  if (!cohosts && !(error instanceof ExpertScheduleConflictError)) {
    return null;
  }
  if (!error.window) return null;
  const when = formatForViewer(
    error.window.startsAt,
    await hostZone(tx, host),
    "EEE d MMM, h:mm a",
  );
  const hostBusy = host.namedAs
    ? `${host.namedAs} is already booked`
    : "You already have something booked";
  const who = cohosts
    ? `${error.namesThen.join(", ")} ${error.namesThen.length > 1 ? "are" : "is"} already booked`
    : hostBusy;
  return new BookingRuleError(
    "SCHEDULE_CONFLICT",
    `${who} at ${when}. Pick another time.`,
  );
}

/**
 * A draft's times are replaced only while it is still a draft. The caller read
 * the event before its lock, so another tab may have published it since.
 */
export async function assertStillDraft(
  tx: Tx,
  planType: "WEBINAR" | "CLASS",
  eventId: string,
): Promise<void> {
  const read = { where: { id: eventId }, select: { status: true } } as const;
  const event =
    planType === "CLASS"
      ? await tx.class.findUnique(read)
      : await tx.webinar.findUnique(read);
  if (event?.status !== "DRAFT") {
    throw new IllegalTransitionError(
      planType === "CLASS" ? "Class" : "Webinar",
      "DRAFT",
      { entityId: eventId, from: event?.status ?? null },
    );
  }
}

/**
 * Whether someone has a seat on the event: what locks its times, here as in the
 * allocator. A payment whose buyer has left locks nothing.
 */
export async function hasLearnerSeat(
  tx: Tx,
  appointmentId: string,
): Promise<boolean> {
  const seats = await tx.appointmentParticipant.count({
    where: { ...liveLearnerSeat(), appointmentId },
  });
  return seats > 0;
}

/**
 * Frees a draft's sessions and keeps its booking row, so links to the booking
 * survive every new date. A session with a room or a remedy is never deleted.
 * Deleted, not cancelled: a new plan numbers its sessions after every row the
 * booking has, so four kept rows would make a class start at session 5.
 */
export async function releaseDraftSessions(
  tx: Tx,
  appointmentId: string,
  lockedMessage: string,
): Promise<void> {
  if (await hasLearnerSeat(tx, appointmentId)) {
    throw new ScheduleLockedError(lockedMessage);
  }
  const live = {
    appointmentId,
    ...liveOccurrenceWhere,
  } satisfies Prisma.AppointmentOccurrenceWhereInput;
  await tx.appointmentOccurrence.deleteMany({
    where: { ...live, meeting: null, incidentRemedies: { none: {} } },
  });
  if ((await tx.appointmentOccurrence.count({ where: live })) > 0) {
    throw new ScheduleLockedError(SESSION_ALREADY_HELD_MESSAGE);
  }
  // The next save from Set times is a new batch, never a replay of the replaced one.
  await tx.appointment.updateMany({
    where: { id: appointmentId },
    data: { allocationIdempotencyKey: null },
  });
}

/**
 * The booking row of a class, made when it has none. A published class without
 * times needs one, because people ask to be told on it.
 */
export async function ensureClassBooking(
  tx: Tx,
  args: {
    classId: string;
    organizationId?: string | null;
    hostUserId?: string;
  },
): Promise<string> {
  const booking = await tx.appointment.findUnique({
    where: { classId: args.classId },
    select: { id: true },
  });
  if (booking) return booking.id;
  const created = await tx.appointment.create({
    data: {
      classId: args.classId,
      appointmentType: "CLASS",
      organizationId: args.organizationId ?? null,
    },
    select: { id: true },
  });
  if (args.hostUserId) {
    await recordParticipants(
      tx,
      created.id,
      [{ userId: args.hostUserId, role: "EXPERT" }],
      { status: "CONFIRMED" },
    );
  }
  return created.id;
}

/** Gives a draft class the sessions starting at `starts`, in place of any it had; none only frees them. */
export async function placeDraftClassSessions(
  tx: Tx,
  args: {
    planId: string;
    classId: string;
    host: { profileId: string; userId?: string };
    starts: readonly Date[];
    durationInHours: number;
    lockedMessage: string;
  },
): Promise<void> {
  const { planId, classId, host } = args;
  const booking = await tx.appointment.findUnique({
    where: { classId },
    select: { id: true },
  });
  const sessions = args.starts.map((startsAt, index) =>
    buildOccurrence({
      startsAt,
      durationInHours: args.durationInHours,
      expertProfileId: host.profileId,
      ordinal: index + 1,
    }),
  );
  if (sessions.length > 0) {
    await assertEditorTimesFree(tx, {
      planType: "CLASS",
      planId,
      host,
      windows: sessions,
      appointmentId: booking?.id,
    });
  }
  if (booking) {
    await releaseDraftSessions(tx, booking.id, args.lockedMessage);
    await tx.appointmentOccurrence.createMany({
      data: sessions.map((s) => ({ ...s, appointmentId: booking.id })),
    });
    await storeClassPromise(tx, classId);
    return;
  }
  if (sessions.length === 0) return;
  const created = await tx.appointment.create({
    data: {
      class: { connect: { id: classId } },
      appointmentType: "CLASS",
      occurrences: { create: sessions },
    },
    select: { id: true },
  });
  await storeClassPromise(tx, classId);
  if (host.userId) {
    await recordParticipants(
      tx,
      created.id,
      [{ userId: host.userId, role: "EXPERT" }],
      { status: "CONFIRMED" },
    );
  }
}
