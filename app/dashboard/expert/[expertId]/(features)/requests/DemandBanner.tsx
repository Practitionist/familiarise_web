"use client";

import Link from "next/link";
import { TrendingUp, X } from "lucide-react";

import { Button } from "@/components/ui/button";

import { useDemandNotice } from "./use-demand-notice";

/**
 * "You're in demand" on the Requests page, shown only when a load signal fires.
 * A paused expert sees the paused notice instead.
 */
export function DemandBanner({ expertId }: Readonly<{ expertId: string }>) {
  const notice = useDemandNotice(expertId);
  if (!notice) return null;

  return (
    <section
      aria-label="You're in demand"
      className="rounded-2xl border border-amber-200 bg-amber-50 p-4 dark:border-amber-900/50 dark:bg-amber-950/30 sm:p-5"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          <TrendingUp className="mt-0.5 h-5 w-5 shrink-0 text-amber-600 dark:text-amber-400" />
          <div className="min-w-0 space-y-1">
            <p className="text-sm font-semibold text-foreground">
              You&apos;re in demand
            </p>
            <ul className="space-y-0.5 text-sm text-foreground">
              {notice.lines.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          </div>
        </div>
        <Button
          variant="ghost"
          size="sm"
          className="-my-1 shrink-0"
          onClick={notice.dismiss}
        >
          <X className="mr-1 h-4 w-4" />
          Dismiss for 7 days
        </Button>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        {notice.pause && (
          <Button
            size="sm"
            variant="outline"
            disabled={notice.pending}
            onClick={notice.pause}
          >
            Pause new bookings
          </Button>
        )}
        {notice.reviewFirst && (
          <Button
            size="sm"
            variant="outline"
            disabled={notice.pending}
            onClick={notice.reviewFirst}
          >
            Review requests first
          </Button>
        )}
        {notice.planLimitHref && (
          <Button size="sm" variant="outline" asChild>
            <Link href={notice.planLimitHref}>Limit plan clients</Link>
          </Button>
        )}
        {notice.addHoursHref && (
          <Button size="sm" variant="outline" asChild>
            <Link href={notice.addHoursHref}>Add more hours</Link>
          </Button>
        )}
      </div>
    </section>
  );
}
