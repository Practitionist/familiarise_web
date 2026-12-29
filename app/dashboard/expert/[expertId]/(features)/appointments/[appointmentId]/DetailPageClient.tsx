"use client";

import { AppointmentDetailClient } from "@/components/appointments/detail/AppointmentDetailClient";
import {
  EXPERT_JOIN_WINDOW_MS,
  upcomingOccurrences,
} from "@/lib/appointments/occurrences";
import type { AppointmentVM } from "@/lib/appointments/view-model";
import type { TAppointment } from "@/types/appointment";
import { useExpertAppointmentsAdapter } from "../ExpertAppointmentsAdapter";
import { getParticipantManagementUrl } from "../utils/participantHelpers";

/** Why an expert the plan still names can no longer run it, and who can change that while a session is ahead. */
function LeftOrganisationNotice({
  organisation,
  vm,
}: Readonly<{ organisation: string; vm: AppointmentVM }>) {
  const ahead =
    upcomingOccurrences(
      vm.occurrences.flatMap((row) =>
        row.endsAt ? [{ ...row, endsAt: row.endsAt }] : [],
      ),
    ).length > 0;
  return (
    <p className="rounded-2xl border border-border/80 bg-card p-5 text-sm [overflow-wrap:anywhere] sm:p-6">
      You have left {organisation}.
      {ahead &&
        ` Ask them to name someone else for this ${vm.kind === "CLASS" ? "class" : "session"}.`}
    </p>
  );
}

export default function DetailPageClient({
  expertId,
  appointmentId,
  operatorView,
  leftOrganisation,
}: Readonly<{
  expertId: string;
  appointmentId: string;
  /** Staff viewing this expert's booking. */
  operatorView: boolean;
  /** The organisation this expert has left, when its plan still names them. */
  leftOrganisation: string | null;
}>) {
  const adapter = useExpertAppointmentsAdapter(expertId);

  return (
    <AppointmentDetailClient
      appointmentId={appointmentId}
      role="expert"
      adapter={adapter}
      backHref={`/dashboard/expert/${expertId}/appointments`}
      supportRequestsBase={`/dashboard/expert/${expertId}/support/requests`}
      joinWindowMs={EXPERT_JOIN_WINDOW_MS}
      expertId={expertId}
      operatorView={operatorView}
      renderNotices={(vm) =>
        leftOrganisation && (
          <LeftOrganisationNotice organisation={leftOrganisation} vm={vm} />
        )
      }
      resourceHrefs={{
        documents: `/dashboard/expert/${expertId}/appointments/${appointmentId}/documents`,
        recordings: `/dashboard/expert/${expertId}/appointments/${appointmentId}/recordings`,
      }}
      participantsHref={(detail) => {
        const appointment = detail.appointment as unknown as TAppointment;
        return getParticipantManagementUrl(appointment, expertId);
      }}
    />
  );
}
