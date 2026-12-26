"use client";

/** The blocks every variant of the Overview is built from. */
import type { ReactNode } from "react";
import type { BillingCycle } from "@prisma/client";

import { EmptyState } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { Figure } from "@/components/dashboard/home/Figure";
import { PersonalHomeSkeleton } from "@/components/dashboard/home/HomeSkeleton";
import { NeedsList } from "@/components/dashboard/home/NeedsList";
import {
  DashboardContent,
  PageHeader,
} from "@/components/dashboard/PageScaffold";
import { Panel, PanelLink, PanelRows } from "@/components/dashboard/Panel";
import type { ActionItem } from "@/lib/enterprise/org-activation";
import { timeAgo } from "@/lib/time/time-ago";
import { formatCurrencyAmountDroppingZeroFraction } from "@/utils/formatting";

import type { ChangeRow } from "./overview-queries";

export const rupees = (paise: number) =>
  formatCurrencyAmountDroppingZeroFraction(paise, "INR");

export const CYCLE_WORD: Record<BillingCycle, string> = {
  MONTHLY: "month",
  QUARTERLY: "quarter",
  ANNUAL: "year",
};

export function OverviewPage({
  description,
  actions,
  children,
}: Readonly<{
  description: string;
  actions?: ReactNode;
  children: ReactNode;
}>) {
  return (
    <>
      <PageHeader
        title="Overview"
        description={description}
        actions={actions}
      />
      <DashboardContent>{children}</DashboardContent>
    </>
  );
}

export function OverviewLoading() {
  return <PersonalHomeSkeleton withHeader={false} />;
}

/** The main column, with the figures beside it on a wide screen. */
export function Columns({
  side,
  children,
}: Readonly<{ side: ReactNode; children: ReactNode }>) {
  return (
    <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_300px]">
      <div className="min-w-0 space-y-6">{children}</div>
      {side && <div className="min-w-0 space-y-6">{side}</div>}
    </div>
  );
}

export interface FigureRow {
  label: string;
  value: string;
  hint: string;
  href: string;
}

export function FiguresPanel({
  title,
  rows,
}: Readonly<{ title: string; rows: FigureRow[] }>) {
  if (rows.length === 0) return null;
  return (
    <Panel title={title}>
      <PanelRows>
        {rows.map((row) => (
          <Figure key={row.label} {...row} />
        ))}
      </PanelRows>
    </Panel>
  );
}

/** "Needs you": absent when nothing waits and every read behind it answered. */
export function Needs({
  items,
  incomplete,
}: Readonly<{ items: ActionItem[]; incomplete: boolean }>) {
  if (items.length === 0 && !incomplete) return null;
  return <NeedsList items={items} incomplete={incomplete} emptyText="" />;
}

export function RecentChanges({
  rows,
  logHref,
  isError,
  onRetry,
}: Readonly<{
  /** Undefined while the read is under way. */
  rows: ChangeRow[] | undefined;
  logHref: string;
  isError: boolean;
  onRetry: () => void;
}>) {
  let body: ReactNode;
  if (isError) {
    body = (
      <ErrorState title="Couldn’t load recent changes" onRetry={onRetry} />
    );
  } else if (!rows) {
    body = (
      <p className="px-4 py-6 text-sm text-muted-foreground sm:px-5">
        Loading…
      </p>
    );
  } else if (rows.length === 0) {
    body = (
      <EmptyState
        className="px-5"
        title="Nothing yet"
        description="Invitations, programs and bills show here as they happen."
      />
    );
  } else {
    body = (
      <PanelRows>
        {rows.map((row, i) => (
          <li
            key={`${row.createdAt}-${i}`}
            className="flex min-h-[60px] flex-wrap items-center justify-between gap-x-4 gap-y-1 px-4 py-3 text-sm sm:flex-nowrap sm:px-5"
          >
            <span className="min-w-0 break-words">{row.description}</span>
            <span className="shrink-0 text-[13px] text-muted-foreground">
              {timeAgo(row.createdAt)}
            </span>
          </li>
        ))}
      </PanelRows>
    );
  }
  return (
    <Panel
      title="Recent changes"
      action={<PanelLink href={logHref}>Activity log</PanelLink>}
    >
      {body}
    </Panel>
  );
}
