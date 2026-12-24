import prisma from "@/lib/prisma";
import { toPlain } from "@/lib/data/serialize";
import { readAppointmentDetail } from "@/lib/data/appointment-detail";
import { resolvePrimaryPlanOwnerIds } from "@/lib/booking/plan-owners";
import { toOccurrenceLike } from "@/lib/appointments/view-model";
import {
  allowsManageTimings,
  isOccurrenceOver,
  liveOccurrences,
  occurrencesOfAppointment,
  upcomingOccurrences,
} from "@/lib/appointments/occurrences";
import type { ManageTimingsAppointmentLike } from "@/lib/scheduling/manage-timings-subject";

/**
 * Resolves the id in `/appointments/[appointmentId]/timings` to where that URL
 * leads, for both of the segment's meanings.
 *
 * A booking that has an `Appointment` row is looked up by that row's id, same
 * as the sibling reschedule route: a webinar or class is planned on the timings
 * page, and a consultation or mentorship is placed on the allocate page. An
 * UNSCHEDULED webinar/class has no `Appointment` row at all, so it travels as
 * a synthetic id (`unscheduled-class-<id>` / `unscheduled-webinar-<id>`), the
 * prefix the expert appointments list gives such a row.
 */

const UNSCHEDULED_CLASS_PREFIX = "unscheduled-class-";
const UNSCHEDULED_WEBINAR_PREFIX = "unscheduled-webinar-";

const collaboratorsInclude = {
  where: { status: "ACCEPTED" as const },
  select: { expertProfileId: true },
} as const;

export type ManageTimingsTarget =
  | {
      /** A webinar or class: the timings page plans it. */
      door: "timings";
      appointment: ManageTimingsAppointmentLike;
      /** Primary plan owner profile IDs permitted to manage slot timings. */
      planOwnerIds: string[];
      /** Live buyer seats; a never-scheduled offering has none. */
      liveSeats: number;
      completedSessions?: number;
      groupTotalSessions?: number;
    }
  | {
      /** A consultation or mentorship: its times are placed on the allocate page. */
      door: "allocate";
      consultationId: string | null;
      mentorshipId: string | null;
      /** The learner holds a confirmed session that has not ended; Reschedule moves it. */
      scheduled: boolean;
      planOwnerIds: string[];
    };

function ownerIds(...ids: (string | null | undefined)[]): string[] {
  return ids.filter((id): id is string => Boolean(id));
}

export async function readManageTimingsTarget(
  targetId: string,
): Promise<ManageTimingsTarget | null> {
  if (targetId.startsWith(UNSCHEDULED_CLASS_PREFIX)) {
    const id = targetId.slice(UNSCHEDULED_CLASS_PREFIX.length);
    const classRow = await prisma.class.findUnique({
      where: { id },
      include: {
        classPlan: { include: { collaborators: collaboratorsInclude } },
      },
    });
    if (!classRow?.classPlan) return null;

    return toPlain<ManageTimingsTarget>({
      door: "timings",
      appointment: {
        appointmentType: "CLASS",
        class: {
          id: classRow.id,
          schedulingPeriodStartsAt: classRow.schedulingPeriodStartsAt,
          schedulingPeriodEndsAt: classRow.schedulingPeriodEndsAt,
          schedulingTimezone: classRow.schedulingTimezone,
          classPlan: classRow.classPlan,
        },
      },
      planOwnerIds: ownerIds(classRow.classPlan.expertProfileId),
      liveSeats: 0,
    });
  }

  if (targetId.startsWith(UNSCHEDULED_WEBINAR_PREFIX)) {
    const id = targetId.slice(UNSCHEDULED_WEBINAR_PREFIX.length);
    const webinarRow = await prisma.webinar.findUnique({
      where: { id },
      include: {
        webinarPlan: { include: { collaborators: collaboratorsInclude } },
      },
    });
    if (!webinarRow?.webinarPlan) return null;

    return toPlain<ManageTimingsTarget>({
      door: "timings",
      appointment: {
        appointmentType: "WEBINAR",
        webinar: { id: webinarRow.id, webinarPlan: webinarRow.webinarPlan },
      },
      planOwnerIds: ownerIds(webinarRow.webinarPlan.expertProfileId),
      liveSeats: 0,
    });
  }

  const detail = await readAppointmentDetail(targetId);
  if (!detail) return null;
  const { appointment } = detail;
  const now = new Date();
  const planOwnerIds = resolvePrimaryPlanOwnerIds(appointment);

  if (
    appointment.appointmentType === "CONSULTATION" ||
    appointment.appointmentType === "MENTORSHIP"
  ) {
    return {
      door: "allocate",
      consultationId: appointment.consultation?.id ?? null,
      mentorshipId: appointment.mentorship?.id ?? null,
      scheduled: !allowsManageTimings(
        appointment.appointmentType,
        upcomingOccurrences(appointment.occurrences, now),
        0,
      ),
      planOwnerIds,
    };
  }
  // A trial has no times to plan here.
  if (
    appointment.appointmentType !== "WEBINAR" &&
    appointment.appointmentType !== "CLASS"
  ) {
    return null;
  }

  // A class is one Appointment whose occurrence rows are its sessions; progress
  // is counted over those rows, as the appointments list's group row counts it.
  const program =
    appointment.appointmentType === "CLASS"
      ? liveOccurrences(occurrencesOfAppointment(appointment))
      : null;

  return {
    door: "timings",
    appointment: {
      appointmentType: appointment.appointmentType,
      // Program-wide, past sessions included: the picker opens on the earliest
      // session still awaiting a time, and falls back to the last one that ran.
      //
      // Through `toOccurrenceLike`, never spread: these rows arrive from an
      // `include` and carry the recording URLs with them, which this route has
      // no business shipping to the client.
      slots: appointment.occurrences.map(toOccurrenceLike),
      webinar: appointment.webinar,
      class: appointment.class,
    },
    planOwnerIds,
    // Buyers only: the host and co-hosts hold participant rows too.
    liveSeats: appointment.participants.filter((p) => p.role === "LEARNER")
      .length,
    completedSessions: program
      ? program.filter((row) => isOccurrenceOver(row, now)).length
      : undefined,
    // The plan's count, not the number of occurrence rows: an unscheduled
    // session is simply absent from them.
    groupTotalSessions:
      appointment.appointmentType === "CLASS"
        ? (appointment.class?.classPlan?.totalSessions ?? undefined)
        : undefined,
  };
}

/**
 * The same read for the organisation that owns a class, by the class's id: null
 * for another organisation's class. Through its booking when it has one, so the
 * sessions already placed are kept.
 */
export async function readOrgClassTimings(
  organizationId: string,
  classId: string,
): Promise<{
  target: ManageTimingsTarget | null;
  appointmentId: string | null;
} | null> {
  const owned = await prisma.class.findFirst({
    where: { id: classId, classPlan: { organizationId } },
    select: { id: true, appointment: { select: { id: true } } },
  });
  if (!owned) return null;
  const appointmentId = owned.appointment?.id ?? null;
  return {
    appointmentId,
    target: await readManageTimingsTarget(
      appointmentId ?? `${UNSCHEDULED_CLASS_PREFIX}${owned.id}`,
    ),
  };
}
