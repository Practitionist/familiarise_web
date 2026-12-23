import { governingBooking } from "@/lib/booking/extra-sessions";

interface RoomBooking {
  appointmentType?: string | null;
  webinar?: unknown;
  class?: unknown;
  extraOf?: { appointmentType?: string | null } | null;
}

/** The type that shapes a room (stage, roles, cap): an extra session's is its class's or mentorship's. */
export function roomAppointmentType(
  appointment: RoomBooking | null | undefined,
): string | null {
  if (!appointment) return null;
  const governing = governingBooking<
    Pick<RoomBooking, "appointmentType">,
    RoomBooking
  >(appointment);
  if (governing.appointmentType) return governing.appointmentType;
  if (appointment.webinar) return "WEBINAR";
  return appointment.class ? "CLASS" : null;
}
