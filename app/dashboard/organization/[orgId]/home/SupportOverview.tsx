"use client";

/**
 * The Overview of the support role: what needs them, the members asking for
 * help and the queue by status. Subjects and statuses only; what a member
 * writes stays private.
 */
import { LinkRow } from "@/components/dashboard/LinkRow";
import { useQueries, useQuery } from "@tanstack/react-query";

import { EmptyState } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { Panel, PanelLink, PanelRows } from "@/components/dashboard/Panel";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import {
  deriveActionCenter,
  type OrgViewer,
} from "@/lib/enterprise/org-activation";
import { supportKeys } from "@/lib/support/support-keys";
import { useViewerZone } from "@/lib/time/use-viewer-zone";
import { formatInViewerZone } from "@/lib/time/viewer-zone";
import { humanizeEnum, type Tone } from "@/lib/ui/tone";

import { evidenceItems } from "./own-needs";
import {
  fetchAnalytics,
  fetchEvidence,
  fetchThreads,
} from "./overview-queries";
import { toSnapshot } from "./snapshot";
import { Columns, FiguresPanel, Needs, OverviewPage } from "./OverviewParts";

const QUEUE = [
  { status: "OPEN", label: "Open", hint: "Waiting for a first reply" },
  { status: "IN_PROGRESS", label: "In progress", hint: "Someone is on it" },
  {
    status: "ESCALATED",
    label: "With the Familiarise team",
    hint: "We will update you",
  },
];

const STATUS: Record<string, { label: string; tone: Tone }> = {
  OPEN: { label: "Open", tone: "caution" },
  IN_PROGRESS: { label: "In progress", tone: "info" },
  ESCALATED: { label: "With the Familiarise team", tone: "caution" },
  RESOLVED: { label: "Resolved", tone: "success" },
  CLOSED: { label: "Closed", tone: "neutral" },
};

/** A stored code as words in sentence case. */
const sentence = (value: string) => {
  const words = humanizeEnum(value).toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
};

export function SupportOverview({
  orgId,
  orgName,
  viewer,
}: Readonly<{ orgId: string; orgName: string; viewer: OrgViewer }>) {
  const { zone } = useViewerZone();
  const base = `/dashboard/organization/${orgId}`;
  const analytics = useQuery({
    queryKey: ["org-analytics", orgId],
    queryFn: () => fetchAnalytics(orgId),
  });
  const evidence = useQuery({
    queryKey: ["org-overview-evidence", orgId],
    queryFn: () => fetchEvidence(orgId),
  });
  const latest = useQuery({
    queryKey: supportKeys.orgThreads(orgId, "overview"),
    queryFn: () => fetchThreads(orgId, "pageSize=3"),
  });
  const counts = useQueries({
    queries: QUEUE.map((q) => ({
      queryKey: supportKeys.orgThreadCount(orgId, q.status),
      queryFn: async () =>
        (await fetchThreads(orgId, `status=${q.status}&pageSize=1`)).pagination
          .total,
    })),
  });

  const needs = [
    ...(analytics.data
      ? deriveActionCenter(toSnapshot(analytics.data), orgId, viewer, { zone })
      : []),
    ...evidenceItems(evidence.data ?? [], orgId, zone),
  ];
  const figures = QUEUE.flatMap((q, i) => {
    const total = counts[i].data;
    return total === undefined
      ? []
      : [
          {
            label: q.label,
            value: String(total),
            hint: q.hint,
            href: `${base}/support/activity?status=${q.status}`,
          },
        ];
  });
  const failedCounts = counts.filter((c) => c.isError);

  return (
    <OverviewPage description="How members are being helped.">
      <Columns side={<FiguresPanel title="At a glance" rows={figures} />}>
        <Needs
          items={needs}
          incomplete={analytics.isError || evidence.isError}
        />
        {failedCounts.length > 0 && (
          <ErrorState
            title="Couldn’t load the support queue"
            onRetry={() => failedCounts.forEach((c) => void c.refetch())}
          />
        )}
        <Panel
          title="Members asking for help"
          action={
            <PanelLink href={`${base}/support/activity`}>See all</PanelLink>
          }
        >
          {latest.isError && (
            <ErrorState
              title={`Couldn’t load ${orgName}’s support cases`}
              onRetry={() => void latest.refetch()}
            />
          )}
          {latest.isPending && (
            <p className="px-4 py-6 text-sm text-muted-foreground sm:px-5">
              Loading…
            </p>
          )}
          {latest.data?.data.length === 0 && (
            <EmptyState
              className="px-5"
              title="Nobody has asked for help"
              description="When a member asks about a session, it shows here."
            />
          )}
          {!!latest.data?.data.length && (
            <>
              <PanelRows>
                {latest.data.data.map((thread) => {
                  const { appointmentType, startsAt, planTitle } =
                    thread.appointment;
                  return (
                    <LinkRow
                      key={thread.id}
                      href={`${base}/support/activity`}
                      title={
                        thread.category
                          ? sentence(thread.category)
                          : "Support case"
                      }
                      detail={[
                        planTitle ??
                          (appointmentType && humanizeEnum(appointmentType)),
                        startsAt &&
                          formatInViewerZone(startsAt, zone, "d MMMM"),
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    >
                      <StatusBadge
                        {...(STATUS[thread.status] ?? {
                          label: humanizeEnum(thread.status),
                          tone: "neutral",
                        })}
                      />
                    </LinkRow>
                  );
                })}
              </PanelRows>
              <p className="border-t border-border px-4 py-3 text-[13px] text-muted-foreground sm:px-5">
                You see the subject and status only. What members write stays
                private.
              </p>
            </>
          )}
        </Panel>
      </Columns>
    </OverviewPage>
  );
}
