import prisma from "@/lib/prisma";
import {
  appointmentViewerSides,
  readAppointmentDetail,
  type TAppointmentDetail,
} from "@/lib/data/appointment-detail";
import { liveParticipant } from "@/lib/booking/participants";
import type { GoParticipation } from "@/lib/dashboard/go";

/**
 * The organisation whose view this viewer opens the booking in. A group seat's
 * holder follows their own seat: only a seat of the booking's own organisation
 * opens there, because an organisation's page admits only its own bookings.
 */
async function viewerOrganizationId(
  userId: string,
  detail: TAppointmentDetail,
): Promise<string | null> {
  const { appointment } = detail;
  const organizationId = appointment.organizationId ?? null;
  if (!organizationId || !(appointment.webinar || appointment.class)) {
    return organizationId;
  }
  const seat = await prisma.appointmentParticipant.findFirst({
    where: {
      appointmentId: appointment.id,
      role: "LEARNER",
      ...liveParticipant(userId),
    },
    select: { organizationId: true },
  });
  if (!seat) return organizationId;
  return seat.organizationId === organizationId ? organizationId : null;
}

/** The viewer's sides of one booking and its organisation, as the go page resolves them; null when it does not exist. */
export async function readGoParticipation(
  userId: string,
  appointmentId: string,
): Promise<GoParticipation | null> {
  // An extra session is opened from the side the viewer has on its class or mentorship.
  const booking = await prisma.appointment.findUnique({
    where: { id: appointmentId },
    select: { extraOfAppointmentId: true },
  });
  const detail = await readAppointmentDetail(
    booking?.extraOfAppointmentId ?? appointmentId,
  );
  if (!detail) return null;
  return {
    ...appointmentViewerSides(userId, detail),
    organizationId: await viewerOrganizationId(userId, detail),
  };
}
