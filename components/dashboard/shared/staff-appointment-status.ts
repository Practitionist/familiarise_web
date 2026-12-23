import { bookingStatus } from "@/lib/appointments/booking-status";
import type {
  StaffAppointment,
  StaffAppointmentType,
} from "@/lib/data/staff-appointments-schema";

/** The row's lowercase wire label as the `AppointmentsType` value: "subscription" is MENTORSHIP. */
export function appointmentTypeOf(type: string): string {
  return type === "subscription" ? "MENTORSHIP" : type.toUpperCase();
}

/** The kinds of booking in the operator's words; "all" is the type filter's no-filter value. */
export const TYPE_OPTIONS = [
  { value: "all", label: "All types" },
  { value: "consultation", label: "Consultation" },
  { value: "subscription", label: "Mentorship" },
  { value: "trial", label: "Trial" },
  { value: "webinar", label: "Webinar" },
  { value: "class", label: "Class" },
];

const TYPE_LABEL: Record<StaffAppointmentType, string> = {
  consultation: "Consultation",
  subscription: "Mentorship",
  trial: "Trial",
  webinar: "Webinar",
  class: "Class",
  extra: "Extra session",
};

export const staffAppointmentTypeLabel = (type: StaffAppointmentType): string =>
  TYPE_LABEL[type];

/** The row's one status: a 1:1 by its booking words, a webinar or class as an event. */
export function staffStatus(appointment: StaffAppointment) {
  const { label, tone } = staffBookingStatus(appointment);
  return { label, tone };
}

/** The line under the badge, such as the sessions waiting on a decision. */
export function staffStatusLine(appointment: StaffAppointment): string {
  return staffBookingStatus(appointment).line;
}

function staffBookingStatus(appointment: StaffAppointment) {
  return bookingStatus(
    {
      kind: appointmentTypeOf(appointment.type),
      status: appointment.status.toUpperCase(),
      source: appointment.bookingSource,
      paid: appointment.payment?.status === "SUCCEEDED",
      // A lapsed hold reads Cancelled only on evidence: its payment expired or failed.
      payLapsed:
        appointment.payment?.status === "EXPIRED" ||
        appointment.payment?.status === "FAILED",
      payDeadline:
        appointment.payment?.status === "PENDING"
          ? appointment.payment.expiresAt
          : undefined,
      eventView: true,
      parkedSessions: appointment.parkedSessions,
      planEnded: appointment.planEnded,
      reschedule: appointment.reschedule
        ? {
            by:
              appointment.reschedule.initiatorRole === "EXPERT"
                ? "CONSULTANT"
                : "REQUESTER",
            proposedStartsAt: null,
            originalStartsAt: null,
            expiresAt: appointment.reschedule.expiresAt,
          }
        : null,
    },
    "STAFF",
  );
}
