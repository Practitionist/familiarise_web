"use client";

import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";

import { Section } from "@/components/dashboard/Section";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Skeleton } from "@/components/ui/skeleton";
import {
  deriveEarningsSchedule,
  type EarningsScheduleRead,
} from "@/lib/dashboard/earnings-schedule";
import { PAYOUT_ZONE, presentationBadge } from "@/lib/dashboard/earnings-state";
import { formatInViewerZone } from "@/lib/time/viewer-zone";
import { formatCurrencyAmount } from "@/utils/formatting";

const inr = (paise: number) => formatCurrencyAmount(paise, "INR");

export const earningsScheduleQueryKey = (consultantId: string) =>
  ["consultant-earnings-schedule", consultantId] as const;

/** The "When you get paid" list: one card per booking, one line per part and state. */
export function EarningsScheduleView({
  read,
  now,
  batchPayoutsCreatedAt,
  payoutBlocked,
  payoutsPaused,
  perPayoutCapPaise,
}: Readonly<{
  read: EarningsScheduleRead;
  now: Date;
  batchPayoutsCreatedAt: ReadonlyArray<Date | string>;
  payoutBlocked: boolean;
  payoutsPaused: boolean;
  perPayoutCapPaise: number | null;
}>) {
  const schedule = useMemo(
    () =>
      deriveEarningsSchedule(read, {
        now,
        batchPayoutsCreatedAt,
        payoutBlocked,
        payoutsPaused,
        perPayoutCapPaise,
      }),
    [
      read,
      now,
      batchPayoutsCreatedAt,
      payoutBlocked,
      payoutsPaused,
      perPayoutCapPaise,
    ],
  );
  if (schedule.groups.length === 0) return null;
  return (
    <Section title="When you get paid">
      <ul className="space-y-3">
        {schedule.groups.map((group) => (
          <li
            key={group.key}
            className="rounded-xl border border-border bg-card"
          >
            <div className="flex flex-wrap items-baseline gap-x-2 border-b border-border px-4 py-2.5 sm:px-5">
              <span className="text-sm font-medium text-foreground">
                {group.title}
              </span>
              {group.startedOn && (
                <span className="text-xs text-muted-foreground">
                  {formatInViewerZone(
                    group.startedOn,
                    PAYOUT_ZONE,
                    "d MMM yyyy",
                  )}
                </span>
              )}
            </div>
            <ul className="divide-y divide-border">
              {group.lines.map((line) => (
                <li
                  key={`${line.ordinal ?? "whole"}:${line.state}:${line.line}`}
                  className="flex items-start gap-3 px-4 py-3 sm:px-5"
                >
                  <div className="min-w-0 flex-1">
                    {line.partLabel && line.state !== "NOT_DELIVERED" && (
                      <p className="text-xs text-muted-foreground">
                        {line.partLabel}
                      </p>
                    )}
                    <p className="text-sm font-medium tabular-nums text-foreground">
                      {inr(line.amountPaise)}
                    </p>
                  </div>
                  <div className="flex max-w-[65%] shrink-0 flex-col items-end gap-1 text-right">
                    <StatusBadge {...presentationBadge(line)} size="sm" />
                    <span className="text-xs text-muted-foreground">
                      {line.line}
                    </span>
                  </div>
                </li>
              ))}
            </ul>
          </li>
        ))}
      </ul>
      {schedule.notes.map((note) => (
        <p key={note} className="mt-3 text-xs text-muted-foreground">
          {note}
        </p>
      ))}
    </Section>
  );
}

/** Fetched when the Activity tab opens; owner-only, like the earnings read beside it. */
export function EarningsSchedule({
  consultantId,
  isOwnDashboard,
  batchPayoutsCreatedAt,
  payoutBlocked,
  payoutsPaused,
  perPayoutCapPaise,
}: Readonly<{
  consultantId: string;
  isOwnDashboard: boolean;
  /** From the earnings read beside it (`batchPayoutTimes`). */
  batchPayoutsCreatedAt: ReadonlyArray<Date | string>;
  /** From the same read's eligibility (`isPayoutBlocked`). */
  payoutBlocked: boolean;
  /** From the same read (`payoutsPaused`). */
  payoutsPaused: boolean;
  /** From the same read (`perPayoutCapPaise`). */
  perPayoutCapPaise: number | null;
}>) {
  const { data, dataUpdatedAt, isLoading, error, refetch } =
    useQuery<EarningsScheduleRead>({
      queryKey: earningsScheduleQueryKey(consultantId),
      queryFn: async () => {
        const res = await fetch("/api/consultant/earnings/schedule");
        if (!res.ok) throw new Error("Failed to fetch the payout schedule");
        return res.json();
      },
      staleTime: 30_000,
      enabled: isOwnDashboard,
    });
  // Each response is dated from when it arrived, and keeps that instant until the next one.
  const now = useMemo(() => new Date(dataUpdatedAt), [dataUpdatedAt]);
  if (isLoading) return <Skeleton className="h-32 w-full rounded-xl" />;
  if (error && !data) {
    return (
      <ErrorState
        onRetry={() => {
          if (isOwnDashboard) void refetch();
        }}
      />
    );
  }
  if (!data) return null;
  return (
    <EarningsScheduleView
      read={data}
      now={now}
      batchPayoutsCreatedAt={batchPayoutsCreatedAt}
      payoutBlocked={payoutBlocked}
      payoutsPaused={payoutsPaused}
      perPayoutCapPaise={perPayoutCapPaise}
    />
  );
}
