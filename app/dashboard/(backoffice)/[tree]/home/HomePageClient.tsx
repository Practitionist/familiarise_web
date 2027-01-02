"use client";

import { useQuery } from "@tanstack/react-query";
import { ChevronRight } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import { z } from "zod";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { useBackofficeNavCounts } from "@/components/dashboard/backoffice/useBackofficeNavCounts";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { FindButton, useOpenFind } from "@/components/dashboard/FindDialog";
import {
  DashboardContent,
  PageHeader,
} from "@/components/dashboard/PageScaffold";
import { Panel, PanelLink, PanelRows } from "@/components/dashboard/Panel";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Skeleton } from "@/components/ui/skeleton";
import { homeNeeds, refundRoomSchema } from "@/lib/backoffice/queues";
import { todayIstKey } from "@/lib/backoffice/list-date-range";
import { todayListQuery } from "@/lib/backoffice/money-list-schemas";
import { todayMoneySchema } from "@/lib/backoffice/today-money-schema";
import { caseKeyOf, parseCaseKey } from "@/lib/support/case-key";
import { nearestDeadlineChip } from "@/lib/support/sla-hint";
import { supportKeys } from "@/lib/support/support-keys";
import { OPERATOR_ZONE } from "@/lib/time/operator-zone";
import type { InboxListResponse } from "@/types/support-case";
import { formatCurrencyAmount } from "@/utils/formatting";
import { cn } from "@/utils/tailwind";

const rupees = (paise: number) => formatCurrencyAmount(paise, "INR");

async function readJson(url: string): Promise<unknown> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Failed to load ${url}`);
  return res.json();
}

const Loading = () => (
  <output aria-busy="true" className="block space-y-3 px-4 py-4 sm:px-5">
    <span className="sr-only">Loading…</span>
    <Skeleton className="h-4 w-3/4" />
    <Skeleton className="h-4 w-1/2" />
    <Skeleton className="h-4 w-2/3" />
  </output>
);

/** One ruled row that opens something: what it is, a line of facts, its state. */
function OpenRow({
  href,
  lead,
  title,
  detail,
  status,
}: Readonly<{
  href: string;
  lead?: ReactNode;
  title: string;
  detail?: ReactNode;
  status?: ReactNode;
}>) {
  return (
    <li>
      <Link
        href={href}
        className="flex min-h-[60px] flex-wrap items-center gap-x-4 gap-y-1.5 px-4 py-3 hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:flex-nowrap sm:px-5"
      >
        {lead}
        <span className="min-w-0 flex-1 basis-48">
          <span className="block break-words text-sm font-medium">{title}</span>
          {detail && (
            <span className="block break-words text-[13px] leading-5 text-muted-foreground">
              {detail}
            </span>
          )}
        </span>
        {status}
        <ChevronRight
          className="hidden h-4 w-4 shrink-0 text-muted-foreground sm:block"
          aria-hidden
        />
      </Link>
    </li>
  );
}

/** One list of what waits on the viewer, most urgent first; each line opens its queue. */
function NeedsYou() {
  const { basePath } = useBackofficeCapability();
  const counts = useBackofficeNavCounts({ detail: true });
  const queues = counts.data?.queues;

  let body: ReactNode;
  if (!queues) {
    body = counts.isError ? (
      <ErrorState
        title="The queues could not be loaded"
        onRetry={() => void counts.refetch()}
      />
    ) : (
      <Loading />
    );
  } else {
    const needs = homeNeeds(queues, Date.now());
    body =
      needs.length === 0 ? (
        <EmptyState
          title="Nothing is waiting"
          description="Work shows here when a person has to decide something."
        />
      ) : (
        <PanelRows>
          {needs.map((need) => (
            <OpenRow
              key={need.key}
              href={`${basePath}/${need.path}`}
              lead={
                <span
                  className={cn(
                    "w-9 shrink-0 text-right text-xl font-semibold tabular-nums tracking-tight",
                    need.badge?.tone === "critical" && "text-rose-700",
                  )}
                >
                  {need.count}
                </span>
              }
              title={need.title}
              detail={need.detail}
              status={need.badge && <StatusBadge {...need.badge} />}
            />
          ))}
        </PanelRows>
      );
  }
  return <Panel title="Needs you">{body}</Panel>;
}

/** Today's money in one ruled band; each figure opens its list on the same day. */
function MoneyToday() {
  const { basePath } = useBackofficeCapability();
  const today = useQuery({
    queryKey: ["backoffice-today-money"],
    queryFn: async () =>
      todayMoneySchema.parse(await readJson("/api/admin/stats")),
    staleTime: 60_000,
    refetchOnWindowFocus: true,
  });

  let body: ReactNode;
  if (!today.data) {
    body = today.isError ? (
      <ErrorState
        title="Today's figures could not be loaded"
        onRetry={() => void today.refetch()}
      />
    ) : (
      <Skeleton className="h-24 w-full rounded-xl" />
    );
  } else {
    const { captured, refunded, disputesOpened, payoutsSent } = today.data;
    // Each link carries the day the figures were counted on and the status each counts.
    const lists = todayListQuery(todayIstKey(new Date(today.data.since)));
    const counted = (n: number, noun: string) =>
      `${n} ${noun}${n === 1 ? "" : "s"}`;
    const figures = [
      {
        label: "Paid to us",
        value: rupees(captured.amountPaise),
        hint: counted(captured.count, "payment"),
        path: `money/payments${lists.payments}`,
      },
      {
        label: "Refunded",
        value: rupees(refunded.amountPaise),
        // A refund has no time of arrival, so its day is the day it was started.
        hint: `${counted(refunded.count, "refund")} started today`,
        path: `money/refunds${lists.refunds}`,
      },
      {
        label: "Sent to experts",
        value: rupees(payoutsSent.amountPaise),
        hint: counted(payoutsSent.count, "payout"),
        path: `money/payouts${lists.payouts}`,
      },
      {
        label: "Disputes opened",
        value: String(disputesOpened),
        hint: "Opens the list",
        path: `money/disputes${lists.disputes}`,
      },
    ];
    body = (
      <ul className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-border bg-border shadow-elevation-1 lg:grid-cols-4">
        {figures.map((figure) => (
          <li key={figure.label} className="min-w-0 bg-card">
            <Link
              href={`${basePath}/${figure.path}`}
              className="block h-full p-4 hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-5"
            >
              <span className="block text-[13px] text-muted-foreground">
                {figure.label}
              </span>
              <span className="mt-1 block break-words text-xl font-semibold tabular-nums tracking-tight">
                {figure.value}
              </span>
              <span className="block text-xs text-muted-foreground">
                {figure.hint}
              </span>
            </Link>
          </li>
        ))}
      </ul>
    );
  }
  return (
    <section aria-labelledby="money-today" className="space-y-3">
      <h2 id="money-today" className="font-semibold">
        Money today
      </h2>
      {body}
    </section>
  );
}

/** What a staff member may still refund themselves in the last 24 hours. */
function RefundRoom() {
  const query = useQuery({
    queryKey: ["backoffice-refund-room"],
    queryFn: async () =>
      refundRoomSchema.parse(await readJson("/api/backoffice/refund-room")),
    // A refund made elsewhere changes this, so coming back asks again.
    refetchOnMount: "always",
    staleTime: 60_000,
    refetchOnWindowFocus: true,
  });
  const room = query.data?.room;
  if (query.data && !room) return null;

  let body: ReactNode;
  if (!room) {
    body = query.isError ? (
      <ErrorState
        title="Your limit could not be loaded"
        onRetry={() => void query.refetch()}
      />
    ) : (
      <Skeleton className="h-16 w-full" />
    );
  } else {
    const used = room.rollingPaise - room.roomPaise;
    const share = Math.min(100, Math.round((used / room.rollingPaise) * 100));
    body = (
      <div className="space-y-2">
        <p className="text-sm">
          <span className="font-semibold tabular-nums">
            {rupees(room.roomPaise)}
          </span>{" "}
          left, {rupees(used)} used
        </p>
        <div
          aria-hidden
          className="h-1.5 overflow-hidden rounded-full bg-muted"
        >
          <div
            className={cn(
              "h-full rounded-full",
              share >= 80 ? "bg-amber-500" : "bg-foreground",
            )}
            style={{ width: `${share}%` }}
          />
        </div>
        <p className="text-[13px] text-muted-foreground">
          Up to {rupees(room.perPaymentPaise)} on one payment, and{" "}
          {rupees(room.rollingPaise)} in any 24 hours. An admin sends anything
          above that.
        </p>
      </div>
    );
  }
  return (
    <Panel title="What you can refund today" padded>
      {body}
    </Panel>
  );
}

const SHOWN_CASES = 3;

/** The open cases with the viewer's name on them, nearest deadline first. */
function YourCases() {
  const { basePath } = useBackofficeCapability();
  const params = "view=mine&sort=sla";
  const query = useQuery({
    queryKey: supportKeys.inboxList(params),
    queryFn: async () =>
      (await readJson(
        `/api/staff/support-inbox?${params}`,
      )) as InboxListResponse,
  });

  let body: ReactNode;
  if (!query.data) {
    body = query.isError ? (
      <ErrorState
        title="Your cases could not be loaded"
        onRetry={() => void query.refetch()}
      />
    ) : (
      <Loading />
    );
  } else if (query.data.rows.length === 0) {
    body = <EmptyState title="No case is with you" />;
  } else {
    body = (
      <PanelRows>
        {query.data.rows.slice(0, SHOWN_CASES).map((row) => {
          const deadline = nearestDeadlineChip(row.sla);
          const id = parseCaseKey(row.key)?.id;
          return (
            <OpenRow
              key={row.key}
              href={`${basePath}/support/${id ? caseKeyOf({ kind: "case", id }) : row.key}`}
              title={row.subject}
              detail={[row.requester.name, deadline?.label]
                .filter(Boolean)
                .join(" · ")}
            />
          );
        })}
      </PanelRows>
    );
  }
  return (
    <Panel
      title="Yours"
      action={
        <PanelLink href={`${basePath}/support?view=mine`}>All yours</PanelLink>
      }
    >
      {body}
    </Panel>
  );
}

const outagesSchema = z.object({
  incidents: z.array(z.object({ startsAt: z.string() })),
});

const openOutagesSchema = z.object({ total: z.number() });

const day = new Intl.DateTimeFormat("en-IN", {
  day: "numeric",
  month: "long",
  timeZone: OPERATOR_ZONE,
});

/** Staff read declared outages: whether one is open, and when the last began. */
function Outages() {
  const { basePath } = useBackofficeCapability();
  const query = useQuery({
    queryKey: ["backoffice-home-outages"],
    queryFn: async () =>
      outagesSchema.parse(await readJson("/api/admin/incidents")),
    staleTime: 60_000,
  });
  // The list is one page, so the open ones are counted by the server.
  const openQuery = useQuery({
    queryKey: ["backoffice-home-open-outages"],
    queryFn: async () =>
      openOutagesSchema.parse(
        await readJson("/api/admin/incidents?state=open"),
      ),
    staleTime: 60_000,
  });
  if (query.isError || openQuery.isError) {
    return (
      <ErrorState
        title="Outages could not be loaded"
        onRetry={() => {
          void query.refetch();
          void openQuery.refetch();
        }}
      />
    );
  }
  if (!query.data || !openQuery.data) return <Loading />;
  const { incidents } = query.data;
  const open = openQuery.data.total;
  const last = incidents[0];
  let title = "No outage is open";
  if (open > 0)
    title = open === 1 ? "1 outage is open" : `${open} outages are open`;
  return (
    <PanelRows>
      <OpenRow
        href={`${basePath}/system-jobs`}
        title={title}
        detail={
          last
            ? `Last one: ${day.format(new Date(last.startsAt))}`
            : "None declared yet"
        }
      />
    </PanelRows>
  );
}

/** Whether anything about the site itself wants a look. */
function SiteWorking() {
  const { basePath, can } = useBackofficeCapability();
  const runsJobs = can("systemJobs.manage");
  const counts = useBackofficeNavCounts({ detail: true });
  if (!runsJobs && !can("incidents.read")) return null;
  const stuck = counts.data?.queues?.systemBacklog?.count;
  let body: ReactNode = <Outages />;
  if (runsJobs) {
    let title = "Checking";
    if (stuck === 0) title = "Nothing is stuck";
    else if (stuck !== undefined)
      title = stuck === 1 ? "1 thing is stuck" : `${stuck} things are stuck`;
    else if (counts.isError) title = "This could not be checked";
    body = (
      <PanelRows>
        <OpenRow
          href={`${basePath}/system-jobs?tab=backlog`}
          title={title}
          detail="Opens System health"
        />
      </PanelRows>
    );
  }
  return <Panel title="Is the site working?">{body}</Panel>;
}

const today = () =>
  new Intl.DateTimeFormat("en-IN", {
    weekday: "long",
    day: "numeric",
    month: "long",
    timeZone: OPERATOR_ZONE,
  }).format(new Date());

/** Home for both trees: what needs the viewer first, then their own work; today's money is admins' only. */
export default function HomePageClient() {
  const openFind = useOpenFind();
  const { can, audience, role } = useBackofficeCapability();
  return (
    <>
      <PageHeader title="Home" description={`${today()}, India time.`} />
      <DashboardContent>
        {openFind && (
          <div className="md:hidden">
            <FindButton onOpen={openFind} label="Find anyone or anything" />
          </div>
        )}
        <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_320px]">
          <div className="min-w-0 space-y-6">
            <NeedsYou />
            {role === "ADMIN" && <MoneyToday />}
          </div>
          <div className="min-w-0 space-y-6">
            {audience === "STAFF" && role === "STAFF" && <RefundRoom />}
            {can("tickets.manage") && <YourCases />}
            <SiteWorking />
          </div>
        </div>
      </DashboardContent>
    </>
  );
}
