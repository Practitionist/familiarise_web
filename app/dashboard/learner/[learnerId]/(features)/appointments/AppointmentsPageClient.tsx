"use client";

import { useMemo } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { DashboardErrorBoundary } from "@/components/DashboardErrorBoundary";
import { PageHeader } from "@/components/dashboard/PageScaffold";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { AppointmentsShell } from "@/components/appointments/AppointmentsShell";
import type { ViewerZone } from "@/lib/time/viewer-zone";
import { DisplayZoneProvider } from "@/lib/time/zoned-format";
import { AppointmentsPageSkeleton } from "@/components/appointments/skeletons";
import { mapLearnerEvents } from "@/lib/appointments/map-learner";
import { createLearnerQueries } from "@/lib/dashboard-queries";
import { useLearnerAppointmentsAdapter } from "@/components/appointments/learner/LearnerAppointmentsAdapter";
import { IncidentRemedyBanner } from "@/components/appointments/learner/IncidentRemedyBanner";
import { MyAlerts } from "@/components/appointments/learner/MyAlerts";
import { useUser } from "../../UserContext";

export default function AppointmentsPageClient({
  learnerId,
  viewerZone,
}: Readonly<{ learnerId: string; viewerZone: ViewerZone }>) {
  const eventsQuery = createLearnerQueries(learnerId).events;
  const {
    data: eventsData,
    isLoading,
    error,
    refetch,
  } = useQuery({
    ...eventsQuery,
    placeholderData: keepPreviousData,
  });

  const adapter = useLearnerAppointmentsAdapter();

  const zone = viewerZone.zone;
  // The route's learner decides which reschedule proposals are theirs, whoever is viewing.
  const { userDetails, learner } = useUser();
  const learnerUserId = learner?.userId ?? null;
  const isOwner = userDetails?.learnerProfileId === learnerId;
  const vms = useMemo(
    () => mapLearnerEvents(eventsData, new Date(), zone, learnerUserId),
    [eventsData, zone, learnerUserId],
  );
  // The alerts read the signed-in viewer's own waitlists.
  const alerts = isOwner ? <MyAlerts viewerZone={viewerZone} /> : null;

  return (
    <DashboardErrorBoundary>
      <PageHeader
        title="Appointments"
        description={`${isOwner ? "Your" : "Their"} consultations, mentorships, webinars, and classes`}
      />
      <IncidentRemedyBanner learnerId={learnerId} zone={viewerZone.zone} />
      <div>
        {isLoading && !eventsData ? (
          <AppointmentsPageSkeleton />
        ) : error ? (
          <>
            {/* The alerts read their own endpoints, so they stay usable. */}
            {alerts}
            <ErrorState
              title="Couldn't load appointments"
              error={error}
              onRetry={() => void refetch()}
            />
          </>
        ) : (
          <DisplayZoneProvider zone={viewerZone.zone}>
            <AppointmentsShell
              vms={vms}
              adapter={adapter}
              viewerZone={viewerZone}
              afterHero={alerts}
              operatorView={!isOwner}
            />
          </DisplayZoneProvider>
        )}
      </div>
    </DashboardErrorBoundary>
  );
}
