"use client";

import { useQueryClient } from "@tanstack/react-query";
import { ArrowRight } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { PlanWeekRail } from "@/components/scheduling/PlanWeekRail";
import { TimePicker } from "@/components/scheduling/TimePicker";
import {
  allocatePolicy,
  type TimePickerSubject,
} from "@/components/scheduling/time-picker-policy";
import type { PlanWeek } from "@/lib/booking/plan-weeks";
import { invalidateRequestReads } from "@/lib/dashboard/requests-inbox-state";
import { useSetBreadcrumbLabel } from "@/components/dashboard/breadcrumb-override";

/**
 * The expert's allocation surface, replacing the dialog the requests table
 * used to open. The grid owns the submit here — `useEventSlotAllocation`
 * inside it POSTs the allocation — so this only decides where to go
 * afterwards: on to the next request awaiting the expert when there is one,
 * otherwise back to the list.
 */
export function AllocateClient({
  subject,
  settled,
  backHref,
  title,
  pinnedAt,
  viewerZone,
  warnings,
  planWeeks,
  nextRequestHref,
}: Readonly<{
  subject: TimePickerSubject;
  /** Paid (or free): decides the lead time a placed session needs. */
  settled: boolean;
  backHref: string;
  title: string;
  /** Open the grid on this instant instead of the resolved focus (#1703 F5). */
  pinnedAt?: Date | null;
  /** The viewer's profile zone from the page, so the grid matches the dashboard (#1703 QA-1). */
  viewerZone: string | null;
  /** Feasibility warnings for a mentorship's coming weeks, shown in the tray. */
  warnings?: string[];
  /** A mentorship's weeks, shown above the grid. */
  planWeeks?: PlanWeek[];
  /** The next booking that awaits this expert, in the Requests list's order; null when none does. */
  nextRequestHref: string | null;
}>) {
  const router = useRouter();
  const queryClient = useQueryClient();
  // Where the saved page leads on, kept as it was at the save.
  const [savedNextHref, setSavedNextHref] = useState<string | null>(null);
  // The weeks as they stood before a save: hidden until the page is read again.
  const [staleWeeks, setStaleWeeks] = useState<PlanWeek[]>();
  // Replaces the generic "allocate" crumb with the booking's own name (#1064).
  useSetBreadcrumbLabel(title);

  const goBack = () => {
    router.push(backHref);
    router.refresh();
  };

  // The grid's hook already announced the outcome (full, partial or saved
  // times), so these only refresh the request counts and navigate.
  const onSaved = () => {
    invalidateRequestReads(queryClient, subject.expertProfileId);
    setStaleWeeks(planWeeks);
    // With another request waiting, the saved page offers it; else the list.
    if (!nextRequestHref) return goBack();
    setSavedNextHref(nextRequestHref);
    // A plan is filled week by week, so coming back to it must not show the weeks from before.
    // A placed consultation has no grid: reading its page again would replace the saved page.
    if (subject.eventType === "mentorship") router.refresh();
  };
  const policy = allocatePolicy(
    {
      onSubmit: onSaved,
      // Allocated elsewhere, or no longer allocatable: the list is the answer.
      onConflict: goBack,
    },
    { settled, replacing: subject.hasReleasedSlots === true },
  );

  if (savedNextHref) {
    return (
      <div
        role="status"
        className="shrink-0 rounded-lg border border-border bg-card p-6"
      >
        <h1 className="text-lg font-semibold">Times saved</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          The times for {title} are saved. Another request is waiting for you.
        </p>
        <div className="mt-4 flex flex-wrap gap-2">
          <Button asChild>
            <Link href={savedNextHref}>
              Next request
              <ArrowRight aria-hidden className="ml-2 h-4 w-4" />
            </Link>
          </Button>
          <Button variant="outline" onClick={goBack}>
            Back to requests
          </Button>
        </div>
      </div>
    );
  }

  return (
    <>
      {nextRequestHref && (
        <div className="flex shrink-0 justify-end">
          <Link
            href={nextRequestHref}
            className="inline-flex items-center gap-1 text-sm font-medium underline underline-offset-4"
          >
            Next request
            <ArrowRight aria-hidden className="h-4 w-4" />
          </Link>
        </div>
      )}
      {planWeeks && planWeeks !== staleWeeks && (
        <PlanWeekRail
          weeks={planWeeks}
          zone={subject.schedulingTimezone ?? viewerZone ?? "UTC"}
        />
      )}
      <TimePicker
        className="min-h-0 flex-1"
        policy={policy}
        subject={subject}
        focusAt={pinnedAt ?? undefined}
        viewerZone={viewerZone}
        onCancel={goBack}
        // Only the request's tentative count moved: reload it and stay here.
        onRequestRefresh={router.refresh}
        warnings={warnings}
      />
    </>
  );
}
