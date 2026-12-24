"use client";

import { useMemo } from "react";

import { AppointmentDetailClient } from "@/components/appointments/detail/AppointmentDetailClient";
import { readOnlyAdapter } from "@/lib/appointments/adapter";
import { EXPERT_JOIN_WINDOW_MS } from "@/lib/appointments/occurrences";
import { useExpertAppointmentsAdapter } from "@/app/dashboard/consultant/[expertId]/(features)/appointments/ExpertAppointmentsAdapter";

/**
 * The delivering expert's view of one org session (#1527 §7.3). Experts used
 * to 404 here because the page admitted only the attendee. Same detail client
 * and expert adapter as the personal tree, so actions stay identical;
 * only `detailHref` is pinned to the org URL so navigating within the detail
 * keeps the expert in the org context.
 */
export function DelivererDetailClient({
  orgId,
  appointmentId,
  expertId,
  readOnly = false,
}: Readonly<{
  orgId: string;
  appointmentId: string;
  expertId: string;
  /** SUSPENDED membership: view and Join only (#1527 decision 6). */
  readOnly?: boolean;
}>) {
  const base = useExpertAppointmentsAdapter(expertId);
  const adapter = useMemo(() => {
    const scoped = {
      ...base,
      detailHref: () =>
        `/dashboard/organization/${orgId}/appointments/${appointmentId}`,
    };
    return readOnly ? readOnlyAdapter(scoped) : scoped;
  }, [base, orgId, appointmentId, readOnly]);

  return (
    <AppointmentDetailClient
      appointmentId={appointmentId}
      role="expert"
      adapter={adapter}
      backHref={`/dashboard/organization/${orgId}/appointments`}
      supportRequestsBase={`/dashboard/organization/${orgId}/support/requests`}
      joinWindowMs={EXPERT_JOIN_WINDOW_MS}
      expertId={expertId}
      // The org page admits only the booking's own learner or expert.
      operatorView={false}
      resourceHrefs={{
        documents: `/dashboard/organization/${orgId}/appointments/${appointmentId}/documents`,
        recordings: `/dashboard/organization/${orgId}/appointments/${appointmentId}/recordings`,
      }}
    />
  );
}
