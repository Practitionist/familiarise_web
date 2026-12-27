"use client";

import { useQuery } from "@tanstack/react-query";
import { Inbox } from "lucide-react";
import { DashboardErrorBoundary } from "@/components/DashboardErrorBoundary";
import { PersonalHomeSkeleton } from "@/components/dashboard/home/HomeSkeleton";
import { EmptyState } from "@/components/dashboard/DataCard";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { createExpertQueries } from "@/lib/dashboard-queries";
import { HomeTab } from "./HomeTab";
import type { ViewerZone } from "@/lib/time/viewer-zone";
import type { TExpertDashboardResponse } from "@/types/expert-events";

export default function HomePageClient({
  expertId,
  viewerZone,
  viewerIsOwner,
  elsewhere,
}: Readonly<{
  expertId: string;
  viewerZone: ViewerZone;
  viewerIsOwner: boolean;
  /** The other-dashboards card, kept on screen when this read fails. */
  elsewhere?: React.ReactNode;
}>) {
  // No staleTime override: it would refetch the payload the page just dehydrated.
  const dashboardQuery = {
    ...createExpertQueries(expertId).dashboard,
    refetchOnWindowFocus: false,
  };
  const {
    data: dashboardData,
    isLoading,
    error,
    refetch,
  } = useQuery<TExpertDashboardResponse>(dashboardQuery);

  // Show skeleton only for initial load when no data exists
  if (isLoading && !dashboardData) {
    // The server page owns the header.
    return <PersonalHomeSkeleton withHeader={false} />;
  }

  if (error && !dashboardData) {
    return (
      <div className="space-y-6">
        {elsewhere}
        <ErrorState
          title="Couldn't load your dashboard"
          description="Check your connection and try again."
          onRetry={() => void refetch()}
        />
      </div>
    );
  }

  if (!dashboardData) {
    return (
      <DashboardErrorBoundary>
        <EmptyState
          icon={Inbox}
          title="No data available"
          description="Dashboard data not found for this expert."
        />
      </DashboardErrorBoundary>
    );
  }

  return (
    <DashboardErrorBoundary>
      <HomeTab
        appointments={dashboardData.appointments}
        expertId={expertId}
        orgSessions={dashboardData.orgSessions}
        clientBookings={dashboardData.clientBookings}
        payoutSetup={dashboardData.payoutSetup}
        needsYou={dashboardData.needsYou}
        sessionsDelivered={dashboardData.sessionsDelivered}
        firstRun={dashboardData.firstRun}
        responseRate={dashboardData.responseRate}
        viewerZone={viewerZone}
        performanceSnapshot={dashboardData.performanceSnapshot}
        financialSummary={dashboardData.financialSummary}
        viewerIsOwner={viewerIsOwner}
        elsewhere={elsewhere}
      />
    </DashboardErrorBoundary>
  );
}
