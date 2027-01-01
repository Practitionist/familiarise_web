"use client";

/** Members' questions about sessions, by subject and status only; what they wrote stays private. */

import { useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { z } from "zod";

import { EmptyState, NoResults } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { FilterBar } from "@/components/dashboard/FilterBar";
import { Refreshing } from "@/components/dashboard/form/parts";
import { Panel, PanelRow, PanelRows } from "@/components/dashboard/Panel";
import { PanelSkeleton } from "@/components/dashboard/PanelSkeleton";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { TablePagination } from "@/components/dashboard/TablePagination";
import { Button } from "@/components/ui/button";
import { useRequireOrgAccess } from "../useOrgRole";
import { caseKeyOf } from "@/lib/support/case-key";
import { humanizeEnum } from "@/lib/ui/tone";
import { supportKeys } from "@/lib/support/support-keys";
import { useZoneClock } from "@/lib/time/use-zone-clock";

import { caseState } from "./case-state";

const TriageList = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      appointmentId: z.string(),
      category: z.string().nullable(),
      status: z.string(),
      /** How the session ended, on a settled no-show case of an organisation that only pays. */
      outcome: z.string().nullish(),
      activeChannel: z.string(),
      lastMessageAt: z.string(),
      createdAt: z.string(),
      canCorrespond: z.boolean().optional(),
      submitterUserId: z.string().nullish(),
      member: z.object({ id: z.string(), name: z.string().nullable() }),
      appointment: z.object({
        appointmentType: z.string().nullish(),
        startsAt: z.string().nullable(),
        planTitle: z.string().nullable(),
      }),
    }),
  ),
  /** Personal requests in sensitive categories are counted, never listed. */
  withheld: z.object({ sensitivePersonal: z.number() }),
  pagination: z.object({ total: z.number() }),
});
type TriageRow = z.infer<typeof TriageList>["data"][number];

export function isOrgOperatorThread(t: {
  category: string | null;
  submitterUserId?: string | null;
  member: { id: string };
}): boolean {
  return (
    t.category === "ORG_ADMIN_DISPUTE" ||
    t.category === "SPONSORSHIP_BILLING" ||
    (Boolean(t.submitterUserId) && t.submitterUserId !== t.member.id)
  );
}

const PAGE_SIZE = 20;

const STATUS_FILTERS = [
  "OPEN",
  "IN_PROGRESS",
  "ESCALATED",
  "RESOLVED",
] as const;

interface FeedbackSummary {
  averageRating: number | null;
  respondents: number | null;
  minRespondents: number;
}

function Rating({ orgId }: Readonly<{ orgId: string }>) {
  const summary = useQuery({
    queryKey: ["org-feedback-summary", orgId],
    queryFn: async (): Promise<{ data: FeedbackSummary | null }> => {
      const res = await fetch(`/api/organizations/${orgId}/feedback-summary`);
      // Behind `quality.read`, narrower than this page: a 403 is not a failure.
      if (res.status === 403) return { data: null };
      if (!res.ok) throw new Error("Failed to load quality summary");
      return res.json();
    },
  });
  const s = summary.data?.data;
  if (summary.data && !s) return null;
  return (
    <Panel title="How members rate their sessions" padded={Boolean(s)}>
      {!s && summary.isError && (
        <ErrorState
          title="We couldn’t load the ratings"
          onRetry={() => void summary.refetch()}
        />
      )}
      {!s && !summary.isError && <PanelSkeleton />}
      {s &&
        (s.averageRating === null ? (
          <p className="text-sm text-muted-foreground">
            An average shows once {s.minRespondents} different people have
            rated.
          </p>
        ) : (
          <p className="text-2xl font-semibold tabular-nums">
            {s.averageRating.toFixed(1)}{" "}
            <span className="text-sm font-normal text-muted-foreground">
              out of 5, from {s.respondents ?? 0} people
            </span>
          </p>
        ))}
    </Panel>
  );
}

function ThreadRow({
  thread: t,
  orgId,
}: Readonly<{ thread: TriageRow; orgId: string }>) {
  const clock = useZoneClock();
  const key = caseKeyOf({
    kind: t.canCorrespond ? "case" : "booking",
    id: t.canCorrespond ? t.id : t.appointmentId,
  });
  return (
    <PanelRow
      title={t.appointment.planTitle ?? "Session"}
      detail={[
        t.member.name ?? "A member",
        t.appointment.startsAt && clock.date(t.appointment.startsAt),
        t.category ? humanizeEnum(t.category) : "Support case",
        t.outcome && `outcome: ${t.outcome}`,
        `last activity ${clock.date(t.lastMessageAt)}`,
        isOrgOperatorThread(t) && "raised by your organisation",
      ]
        .filter(Boolean)
        .join(" · ")}
      status={<StatusBadge {...caseState(t.status)} size="sm" />}
      actions={
        <Button variant="outline" className="min-h-10" asChild>
          <Link
            href={`/dashboard/organization/${orgId}/support/requests/${key}`}
          >
            {t.canCorrespond ? "Open" : "Raise it"}
          </Link>
        </Button>
      }
    />
  );
}

export function OrgSupportTriage({ orgId }: Readonly<{ orgId: string }>) {
  const { allowed, isLoading: gateLoading } = useRequireOrgAccess(orgId, {
    permission: "operations.read",
  });
  const initial = useSearchParams()?.get("status") ?? "";
  const [status, setStatus] = useState<string>(
    STATUS_FILTERS.some((f) => f === initial) ? initial : "",
  );
  const [page, setPage] = useState(1);

  const threads = useQuery({
    queryKey: [...supportKeys.orgThreads(orgId, status), page],
    enabled: allowed,
    placeholderData: keepPreviousData,
    queryFn: async () => {
      const params = new URLSearchParams({
        page: String(page),
        pageSize: String(PAGE_SIZE),
      });
      if (status) params.set("status", status);
      const res = await fetch(
        `/api/organizations/${orgId}/support-threads?${params}`,
      );
      if (!res.ok) throw new Error("Failed to load support triage");
      return TriageList.parse(await res.json());
    },
  });

  if (gateLoading) return <PanelSkeleton />;
  if (!allowed) return null;

  const data = threads.data;
  const withheld = data?.withheld.sensitivePersonal ?? 0;
  const total = data?.pagination.total ?? 0;

  const list = () => {
    if (threads.isError && !data) {
      return (
        <ErrorState
          title="We couldn’t load members’ questions"
          description="This doesn’t mean there are none. Check your connection and try again."
          onRetry={() => void threads.refetch()}
        />
      );
    }
    if (!data) return <PanelSkeleton />;
    if (data.data.length === 0) {
      return status ? (
        <NoResults />
      ) : (
        <EmptyState
          className="px-5"
          title="No questions from members"
          description="When a member asks for help with a session, its subject and status show here."
        />
      );
    }
    return (
      <Refreshing when={threads.isPlaceholderData}>
        <PanelRows>
          {data.data.map((t) => (
            <ThreadRow key={t.id} thread={t} orgId={orgId} />
          ))}
        </PanelRows>
      </Refreshing>
    );
  };

  return (
    <div className="space-y-6">
      <Rating orgId={orgId} />
      <Panel title="Members’ questions" count={data ? total : undefined}>
        <FilterBar
          className="border-b border-border px-4 py-3 sm:px-5 [&_button]:min-h-10"
          selects={[
            {
              key: "status",
              label: "Status",
              value: status || "ANY",
              options: [
                { value: "ANY", label: "Any status" },
                ...STATUS_FILTERS.map((f) => ({
                  value: f,
                  label: caseState(f).label,
                })),
              ],
              onChange: (v) => {
                setStatus(v === "ANY" ? "" : v);
                setPage(1);
              },
            },
          ]}
        />
        {list()}
        {total > PAGE_SIZE && (
          <TablePagination
            className="border-t border-border px-4 py-3 sm:px-5"
            page={page}
            pageSize={PAGE_SIZE}
            total={total}
            onPageChange={setPage}
          />
        )}
        <p className="border-t border-border px-4 py-3 text-[13px] text-muted-foreground sm:px-5">
          You see the subject and status only.
          {withheld > 0 &&
            ` ${withheld} personal ${withheld === 1 ? "request is" : "requests are"} not listed because of what ${withheld === 1 ? "it is" : "they are"} about.`}{" "}
          “Raise it” starts your organisation’s own case about that session.
        </p>
      </Panel>
    </div>
  );
}
