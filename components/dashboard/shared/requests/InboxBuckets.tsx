"use client";

import type { ReactNode } from "react";

import {
  INBOX_BUCKETS,
  type InboxBucket,
  type InboxRowInput,
} from "@/lib/dashboard/requests-inbox-state";

import { cn } from "@/utils/tailwind";

import { BUCKET_LABEL } from "./labels";

/**
 * One card per request, on a tinted tray for each deadline bucket (amber for
 * today). Rows are grouped under their bucket, in bucket order, keeping the
 * read's sort inside each. A bucket with no rows does not render. A flat
 * list (`flat`) is for the Declined chip and the time sorts. Header counts
 * are the bucket's total across every page when the read supplies them.
 */
export function InboxBuckets({
  rows,
  flat,
  totals,
  renderRow,
}: Readonly<{
  rows: InboxRowInput[];
  flat: boolean;
  totals: Record<InboxBucket, number> | null;
  renderRow: (row: InboxRowInput) => ReactNode;
}>) {
  if (flat) {
    return <ul className="space-y-2">{rows.map(renderRow)}</ul>;
  }
  const groups = new Map<InboxBucket, InboxRowInput[]>();
  for (const row of rows) {
    groups.set(row.bucket, [...(groups.get(row.bucket) ?? []), row]);
  }
  return (
    <div className="space-y-4">
      {INBOX_BUCKETS.filter((bucket) => groups.has(bucket)).map((bucket) => {
        const { title, hint } = BUCKET_LABEL[bucket];
        const bucketRows = groups.get(bucket) ?? [];
        const today = bucket === "answer-today";
        return (
          <section
            key={bucket}
            aria-labelledby={`inbox-bucket-${bucket}`}
            className={cn(
              "rounded-2xl border p-2 sm:p-3",
              today
                ? "border-amber-300 bg-amber-50 dark:border-amber-900/60 dark:bg-amber-950/30"
                : "border-border bg-zinc-100 dark:bg-zinc-900",
            )}
          >
            <header className="flex items-baseline gap-2 px-2 pb-2.5 pt-1">
              <h2
                id={`inbox-bucket-${bucket}`}
                className="shrink-0 text-sm font-semibold text-foreground"
              >
                {title}
                <span className="ml-1.5 text-[13px] font-normal text-zinc-600 dark:text-zinc-400">
                  {totals?.[bucket] ?? bucketRows.length}
                </span>
              </h2>
              <p className="hidden text-[13px] text-zinc-600 dark:text-zinc-400 sm:block">
                {hint}
              </p>
            </header>
            <ul className="space-y-2">{bucketRows.map(renderRow)}</ul>
          </section>
        );
      })}
    </div>
  );
}
