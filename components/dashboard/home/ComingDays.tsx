import Link from "next/link";
import type { ReactNode } from "react";

import { CounterpartAvatar } from "@/components/appointments/CounterpartAvatar";
import { Panel, PanelLink } from "@/components/dashboard/Panel";
import type { PersonVM } from "@/lib/appointments/view-model";
import type { ViewerZone } from "@/lib/time/viewer-zone";

import { dayHeading, sessionTimes } from "./labels";

export interface ComingRow {
  key: string;
  startsAt: Date;
  endsAt: Date;
  title: string;
  href: string;
  person: PersonVM;
  /** Type, who it is with, progress and sponsor. */
  detail: ReactNode;
  badges?: ReactNode;
  statusBadge?: ReactNode;
  /** A Join button, while joining is open. */
  action?: ReactNode;
}

/** The rows after the next session, under one heading for each of the viewer's days. */
export function ComingDays({
  rows,
  viewerZone,
  now,
  allHref,
  empty,
}: Readonly<{
  /** Already sorted by start time. */
  rows: ComingRow[];
  viewerZone: ViewerZone;
  now: Date;
  allHref: string;
  empty: ReactNode;
}>) {
  const days: { label: string; rows: ComingRow[] }[] = [];
  for (const row of rows) {
    const label = dayHeading(row.startsAt, viewerZone, now);
    const last = days.at(-1);
    if (last?.label === label) last.rows.push(row);
    else days.push({ label, rows: [row] });
  }
  return (
    <Panel
      title="Coming up"
      action={<PanelLink href={allHref}>All appointments</PanelLink>}
    >
      {days.length === 0 && empty}
      {days.map((day) => (
        <div key={day.label} className="border-b border-border last:border-b-0">
          <h3 className="border-b border-border bg-muted/50 px-4 py-1.5 text-[13px] font-medium text-muted-foreground sm:px-5">
            {day.label}
          </h3>
          <ul className="divide-y divide-border">
            {day.rows.map((row) => (
              <li
                key={row.key}
                className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2.5 sm:gap-x-4 sm:px-5"
              >
                <div className="w-20 shrink-0 tabular-nums">
                  <p className="text-sm font-medium">
                    {sessionTimes(row, viewerZone).from}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    to {sessionTimes(row, viewerZone).to}
                  </p>
                </div>
                <CounterpartAvatar
                  counterpart={row.person}
                  className="hidden h-10 w-10 shrink-0 sm:flex"
                  fallbackClassName="bg-muted text-muted-foreground text-sm"
                />
                <div className="min-w-0 flex-1 basis-44">
                  <p className="flex flex-wrap items-center gap-x-2 text-sm font-medium">
                    <Link
                      href={row.href}
                      className="-my-2.5 inline-block break-words py-2.5 rounded-sm underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      {row.title}
                    </Link>
                    {row.badges}
                  </p>
                  <p className="break-words text-[13px] text-muted-foreground">
                    {row.detail}
                  </p>
                </div>
                {(row.statusBadge || row.action) && (
                  // Under the title until the list is wide enough for one line.
                  <div className="flex w-full shrink-0 items-center gap-3 pl-[92px] sm:pl-[152px] xl:w-auto xl:pl-0">
                    {row.statusBadge}
                    {row.action}
                  </div>
                )}
              </li>
            ))}
          </ul>
        </div>
      ))}
    </Panel>
  );
}
