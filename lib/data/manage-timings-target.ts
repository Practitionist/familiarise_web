import prisma from "@/lib/prisma";
import { toPlain } from "@/lib/data/serialize";
import {
  readAppointmentDetail,
  type TAppointmentDetail,
} from "@/lib/data/appointment-detail";
import { resolvePrimaryPlanOwnerIds } from "@/lib/booking/plan-owners";
import { toOccurrenceLike } from "@/lib/appointments/view-model";
import { normalizeStatus } from "@/lib/appointments/status";
import { planProgressOf } from "@/lib/appointments/subscription-progress";
import {
  isOccurrenceOver,
  liveOccurrences,
  occurrencesOfAppointment,
} from "@/lib/appointments/occurrences";
import type { ManageTimingsAppointmentLike } from "@/lib/scheduling/manage-timings-subject";

/**
 * Resolves the id in `/appointments/[appointmentId]/timings` to the data the
 * page needs, for both of that segment's meanings.
 *
 * A scheduled instance (consultation/subscription/webinar/class that already
 * has an `Appointment` row) is looked up by that row's id, same as the
 * sibling reschedule route. An UNSCHEDULED webinar/class has no `Appointment`
 * row at all — that is what "unscheduled" means — so it travels as a
 * synthetic id (`unscheduled-class-<id>` / `unscheduled-webinar-<id>`), the
 * same prefix the consultant appointments list already used client-side
 * before this route existed.
 */

const UNSCHEDULED_CLASS_PREFIX = "unscheduled-class-";
const UNSCHEDULED_WEBINAR_PREFIX = "unscheduled-webinar-";

const collaboratorsInclude = {
  where: { status: "ACCEPTED" as const },
  select: { expertProfileId: true },
} as const;

export interface ManageTimingsTarget {
  appointment: ManageTimingsAppointmentLike;
  /** Primary plan owner profile IDs permitted to manage slot timings. */
  planOwnerIds: string[];
  completedSessions?: number;
  groupTotalSessions?: number;
}

/**
 * "N of M sessions": a subscription by its list rows' held-sessions rule; a
 * class counts its elapsed sessions against the class plan's total.
 */
function programProgressOf(
  appointment: TAppointmentDetail["appointment"],
  now: Date,
): { completed?: number; total?: number } {
  const live = liveOccurrences(occurrencesOfAppointment(appointment));
  if (appointment.appointmentType === "MENTORSHIP") {
    return planProgressOf({
      subscription: appointment.mentorship,
      status: normalizeStatus(appointment.mentorship?.status),
      appointments: [appointment],
      live,
    });
  }
  if (appointment.appointmentType === "CLASS") {
    return {
      completed: live.filter((row) => isOccurrenceOver(row, now)).length,
      total: appointment.class?.classPlan?.totalSessions ?? undefined,
    };
  }
  return {};
}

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
      appointment: {
        appointmentType: "CLASS",
        class: {
          id: classRow.id,
          schedulingPeriodStartsAt: classRow.schedulingPeriodStartsAt,
          schedulingPeriodEndsAt: classRow.schedulingPeriodEndsAt,
          classPlan: classRow.classPlan,
        },
      },
      planOwnerIds: ownerIds(classRow.classPlan.expertProfileId),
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
      appointment: {
        appointmentType: "WEBINAR",
        webinar: { id: webinarRow.id, webinarPlan: webinarRow.webinarPlan },
      },
      planOwnerIds: ownerIds(webinarRow.webinarPlan.expertProfileId),
    });
  }

  const detail = await readAppointmentDetail(targetId);
  if (!detail) return null;
  const { appointment } = detail;
  const now = new Date();

  if (
    appointment.appointmentType !== "CONSULTATION" &&
    appointment.appointmentType !== "MENTORSHIP" &&
    appointment.appointmentType !== "WEBINAR" &&
    appointment.appointmentType !== "CLASS"
  ) {
    return null;
  }

  const planOwnerIds = resolvePrimaryPlanOwnerIds(appointment);

  const progress = programProgressOf(appointment, now);

  return {
    // Narrowed shape only: the guard above already ruled out TRIAL, but Prisma's
    // enum comparison doesn't narrow `appointment.appointmentType` for TS, and
    // this also keeps payment/organization/trial off a type this route
    // never reads.
    appointment: {
      appointmentType: appointment.appointmentType as
        "CONSULTATION" | "MENTORSHIP" | "WEBINAR" | "CLASS",
      // Program-wide, past sessions included: the picker opens on the earliest
      // session still awaiting a time, and falls back to the last one that
      // ran when everything is over (#1073).
      //
      // Through `toOccurrenceLike`, never spread: these rows arrive from an
      // `include` and carry the attendee list and recording URLs with them,
      // which this route has no business shipping to the client.
      slots: appointment.occurrences.map(toOccurrenceLike),
      consultation: appointment.consultation,
      mentorship: appointment.mentorship,
      webinar: appointment.webinar,
      class: appointment.class,
    },
    planOwnerIds,
    completedSessions: progress.completed,
    groupTotalSessions: progress.total,
  };
}
