import {
  appointmentViewerSides,
  readAppointmentDetail,
} from "@/lib/data/appointment-detail";
import type { GoParticipation } from "@/lib/dashboard/go";

/** The viewer's sides of one booking and its organisation, as the go page resolves them; null when it does not exist. */
export async function readGoParticipation(
  userId: string,
  appointmentId: string,
): Promise<GoParticipation | null> {
  const detail = await readAppointmentDetail(appointmentId);
  if (!detail) return null;
  return {
    ...appointmentViewerSides(userId, detail),
    organizationId: detail.appointment.organizationId ?? null,
  };
}
