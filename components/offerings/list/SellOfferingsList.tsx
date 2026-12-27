"use client";

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useSearchParams } from "next/navigation";

import { ErrorState } from "@/components/dashboard/ErrorState";
import { EventManagementDashboard } from "@/components/planner/components/EventManagementDashboard";
import { createExpertQueries } from "@/lib/dashboard-queries";
import { SellViewSchema } from "@/lib/dashboard/sell-pages";
import type { OfferingPlanType } from "@/lib/offerings/stats";

import { OfferingListSkeleton } from "./OfferingListSkeleton";

// 1:1 and mentorship tabs list plans only; the planner read is group events.
const NO_GROUP_EVENTS = { webinars: [], classes: [], participantCounts: {} };

/** One Sell tab's plans; webinar and class instances come from the planner. */
export function SellOfferingsList({
  expertId,
  type,
}: Readonly<{ expertId: string; type: OfferingPlanType }>) {
  const view = SellViewSchema.parse(useSearchParams().get("view"));
  const group = type === "webinar" || type === "class";
  // Refetches keep current cards mounted instead of flashing a skeleton.
  const planner = useQuery({
    ...createExpertQueries(expertId).planner,
    placeholderData: keepPreviousData,
    enabled: group,
  });

  if (!group) {
    return (
      <EventManagementDashboard
        expertId={expertId}
        data={NO_GROUP_EVENTS}
        type={type}
      />
    );
  }
  if (planner.isLoading && !planner.data) {
    return <OfferingListSkeleton view={view} />;
  }
  if (planner.error || !planner.data) {
    return (
      <ErrorState
        title="Couldn't load your programs"
        description="Your webinars and classes didn't load. Try again."
        onRetry={() => void planner.refetch()}
      />
    );
  }
  return (
    <EventManagementDashboard
      expertId={expertId}
      data={planner.data}
      type={type}
    />
  );
}
