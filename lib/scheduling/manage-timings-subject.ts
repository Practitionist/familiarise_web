import type { TimePickerSubject } from "@/components/scheduling/time-picker-policy";
import type { OccurrenceLike } from "@/lib/appointments/view-model";
import { getClassPlanDefaults, type ClassPlanType } from "@/utils/classPlans";

/**
 * Turns a webinar or class into what the "manage timings" page needs.
 *
 * Structural, not a Prisma payload type: the same fields come from a real
 * Appointment (already has some slots) or a bare Class/Webinar row (nothing
 * scheduled yet), see lib/data/manage-timings-target.ts for which. This only
 * ever reads what both can supply.
 */

export type ManageTimingsAppointmentType = "WEBINAR" | "CLASS";

export interface ManageTimingsAppointmentLike {
  appointmentType: ManageTimingsAppointmentType;
  /**
   * Every session of the program, past ones included — what the picker opens
   * focused on (#1073). A bare Class/Webinar row has none, which is itself
   * the answer there.
   */
  slots?: OccurrenceLike[];
  webinar?: {
    id?: string | null;
    webinarPlan?: {
      durationInHours?: number | null;
      title?: string | null;
    } | null;
  } | null;
  class?: {
    id?: string | null;
    schedulingPeriodStartsAt?: string | Date | null;
    schedulingPeriodEndsAt?: string | Date | null;
    /** The class's own zone, which its weekly pattern is read in whoever views it. */
    schedulingTimezone?: string | null;
    classPlan?: {
      title?: string | null;
      sessionsPerWeek?: number | null;
      durationInMonths?: number | null;
      sessionDurationInHours?: number | null;
      totalSessions?: number | null;
    } | null;
  } | null;
}

interface EventDetails {
  eventType: "webinar" | "class";
  eventId: string;
  sessionsPerWeek?: number;
  durationInMonths: number;
  durationInHours: number;
  totalSessions?: number;
  title: string;
  planType?: ClassPlanType;
}

function getEventDetails(
  appointment: ManageTimingsAppointmentLike,
): EventDetails {
  switch (appointment.appointmentType) {
    case "WEBINAR":
      return {
        eventType: "webinar",
        eventId: appointment.webinar?.id || "",
        sessionsPerWeek: 1,
        durationInMonths: 1,
        durationInHours: appointment.webinar?.webinarPlan?.durationInHours || 1,
        title: appointment.webinar?.webinarPlan?.title || "Webinar",
      };
    case "CLASS": {
      const classPlan = appointment.class?.classPlan;
      // getClassPlanDefaults predates nullable Prisma fields — null and
      // "not provided" mean the same thing here, so normalize to undefined.
      const defaults = getClassPlanDefaults({
        title: classPlan?.title ?? undefined,
        sessionsPerWeek: classPlan?.sessionsPerWeek ?? undefined,
        durationInMonths: classPlan?.durationInMonths ?? undefined,
        sessionDurationInHours: classPlan?.sessionDurationInHours ?? undefined,
      });
      return {
        eventType: "class",
        eventId: appointment.class?.id || "",
        sessionsPerWeek: defaults.classesPerWeek,
        durationInMonths: defaults.durationInMonths,
        durationInHours:
          classPlan?.sessionDurationInHours ?? defaults.sessionDurationInHours,
        totalSessions: classPlan?.totalSessions ?? undefined,
        title: classPlan?.title || "Class",
        planType: defaults.type,
      };
    }
  }
}

/** Only a class carries a scheduling period to clamp to. */
function getSchedulingPeriod(appointment: ManageTimingsAppointmentLike): {
  start?: Date;
  end?: Date;
} {
  const event =
    appointment.appointmentType === "CLASS" ? appointment.class : null;
  return {
    start: event?.schedulingPeriodStartsAt
      ? new Date(event.schedulingPeriodStartsAt)
      : undefined,
    end: event?.schedulingPeriodEndsAt
      ? new Date(event.schedulingPeriodEndsAt)
      : undefined,
  };
}

function appendProgressText(
  baseText: string,
  completed?: number,
  total?: number,
): string {
  if (completed && completed > 0 && total) {
    const remaining = total - completed;
    return `${baseText} ${completed} of ${total} sessions completed — select times for the remaining ${remaining}.`;
  }
  return baseText;
}

function getDescription(
  appointment: ManageTimingsAppointmentLike,
  eventDetails: EventDetails,
  completedSessions?: number,
  groupTotalSessions?: number,
): string {
  switch (appointment.appointmentType) {
    case "WEBINAR":
      return "Select consecutive time slots for your webinar session.";
    case "CLASS": {
      const sessionDuration = eventDetails.durationInHours || 1;
      const durationText =
        sessionDuration === 1 ? "1 hour" : `${sessionDuration} hours`;
      const sessionsPerWeek = eventDetails.sessionsPerWeek || 1;
      const classBaseText = `Schedule ${sessionsPerWeek} session${sessionsPerWeek !== 1 ? "s" : ""} per week. Each session is ${durationText}.`;
      return appendProgressText(
        classBaseText,
        completedSessions,
        groupTotalSessions,
      );
    }
  }
}

export interface ManageTimingsClassInfo {
  planType: ClassPlanType;
  sessionsPerWeek: number;
  durationInMonths: number;
  durationInHours: number;
}

export interface ManageTimingsSubject {
  subject: TimePickerSubject;
  /** The offering's own title, for the page header — not "Manage timings"
   *  on every tab (#1064 pattern, matches the other three routes). */
  title: string;
  description: string;
  /** Only classes show the plan-type badge + scheduling tip. */
  classInfo?: ManageTimingsClassInfo;
}

export function buildManageTimingsSubject(
  consultantId: string,
  appointment: ManageTimingsAppointmentLike,
  completedSessions?: number,
  groupTotalSessions?: number,
): ManageTimingsSubject {
  const eventDetails = getEventDetails(appointment);
  const schedulingPeriod = getSchedulingPeriod(appointment);

  return {
    title: eventDetails.title,
    description: getDescription(
      appointment,
      eventDetails,
      completedSessions,
      groupTotalSessions,
    ),
    classInfo:
      appointment.appointmentType === "CLASS"
        ? {
            planType: eventDetails.planType ?? "Custom",
            sessionsPerWeek: eventDetails.sessionsPerWeek ?? 1,
            durationInMonths: eventDetails.durationInMonths,
            durationInHours: eventDetails.durationInHours,
          }
        : undefined,
    subject: {
      expertProfileId: consultantId,
      eventType: eventDetails.eventType,
      eventId: eventDetails.eventId,
      durationInMonths: eventDetails.durationInMonths,
      sessionsPerWeek: eventDetails.sessionsPerWeek,
      // One duration field, two meanings — see time-picker-subject.ts.
      durationInHours:
        eventDetails.eventType === "webinar"
          ? eventDetails.durationInHours
          : undefined,
      sessionDurationInHours:
        eventDetails.eventType === "class"
          ? eventDetails.durationInHours
          : undefined,
      totalSessions: eventDetails.totalSessions,
      // Guard rails: keep selection inside the plan's scheduling period.
      allowedStart: schedulingPeriod.start,
      allowedEnd: schedulingPeriod.end,
      slots: appointment.slots,
      schedulingTimezone: appointment.class?.schedulingTimezone ?? undefined,
    },
  };
}
