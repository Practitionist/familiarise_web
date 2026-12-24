"use client";

import { AppointmentDetailClient } from "@/components/appointments/detail/AppointmentDetailClient";
import { EXPERT_JOIN_WINDOW_MS } from "@/lib/appointments/occurrences";
import type { TAppointment } from "@/types/appointment";
import { useExpertAppointmentsAdapter } from "../ExpertAppointmentsAdapter";
import { getParticipantManagementUrl } from "../utils/participantHelpers";

export default function DetailPageClient({
  expertId,
  appointmentId,
  operatorView,
}: Readonly<{
  expertId: string;
  appointmentId: string;
  /** Staff viewing this expert's booking. */
  operatorView: boolean;
}>) {
  const adapter = useExpertAppointmentsAdapter(expertId);

  return (
    <AppointmentDetailClient
      appointmentId={appointmentId}
      role="expert"
      adapter={adapter}
      backHref={`/dashboard/consultant/${expertId}/appointments`}
      supportRequestsBase={`/dashboard/consultant/${expertId}/support/requests`}
      joinWindowMs={EXPERT_JOIN_WINDOW_MS}
      expertId={expertId}
      operatorView={operatorView}
      resourceHrefs={{
        documents: `/dashboard/consultant/${expertId}/appointments/${appointmentId}/documents`,
        recordings: `/dashboard/consultant/${expertId}/appointments/${appointmentId}/recordings`,
      }}
      participantsHref={(detail) => {
        const appointment = detail.appointment as unknown as TAppointment;
        return getParticipantManagementUrl(appointment, expertId);
      }}
    />
  );
}
