"use client";

/** Reports: what was booked and spent, how sessions were rated, and who is here. */
import { useQuery } from "@tanstack/react-query";
import type { OrgRole } from "@prisma/client";
import { z } from "zod";

import { EmptyState } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { LinkRow } from "@/components/dashboard/LinkRow";
import {
  DashboardContent,
  DashboardHeader,
} from "@/components/dashboard/PageScaffold";
import { Panel, PanelRow, PanelRows } from "@/components/dashboard/Panel";
import { PanelSkeleton } from "@/components/dashboard/PanelSkeleton";
import { Button } from "@/components/ui/button";
import { rupees } from "@/lib/dashboard/org-commerce/days";
import { MEMBER_ROLE_LABEL } from "@/lib/labels/org-labels";

import { useOrgRole, useRequireOrgAccess } from "../useOrgRole";
import { MonthBars } from "./MonthBars";
import { reportCsv, type MonthPoint, type ProgramUse } from "./report-csv";

interface OrgReport {
  members: { byRole: { role: OrgRole; count: number }[] };
  monthlySeries?: MonthPoint[];
  programBreakdown?: ProgramUse[];
}

const Quality = z.object({
  data: z.object({
    averageRating: z.number().nullable(),
    totalResponses: z.number().nullable(),
    respondents: z.number().nullable(),
    averageRating30d: z.number().nullable(),
    minRespondents: z.number(),
    byExpert: z.array(
      z.object({
        expertProfileId: z.string(),
        name: z.string().nullable(),
        average: z.number().nullable(),
        respondents: z.number().nullable(),
      }),
    ),
    expertsSuppressed: z.number(),
  }),
});

async function read(url: string): Promise<unknown> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Request failed: ${res.status}`);
  return res.json();
}

const plural = (n: number, one: string, many = `${one}s`) =>
  `${n.toLocaleString("en-IN")} ${n === 1 ? one : many}`;

/** ₹92k, ₹1.5L: a figure that fits above a bar. */
function compact(paise: number): string {
  const value = paise / 100;
  const units: [number, string][] = [
    [10_000_000, "Cr"],
    [100_000, "L"],
    [1000, "k"],
  ];
  const unit = units.find(([size]) => value >= size);
  if (!unit) return `₹${Math.round(value)}`;
  return `₹${Number((value / unit[0]).toFixed(1))}${unit[1]}`;
}

function download(orgId: string, csv: string) {
  const url = URL.createObjectURL(
    new Blob([csv], { type: "text/csv;charset=utf-8;" }),
  );
  const a = document.createElement("a");
  a.href = url;
  a.download = `org-${orgId}-report.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

function Ratings({ orgId }: Readonly<{ orgId: string }>) {
  const quality = useQuery({
    queryKey: ["org-feedback-summary", orgId],
    queryFn: async () =>
      Quality.parse(await read(`/api/organizations/${orgId}/feedback-summary`)),
  });
  const s = quality.data?.data;
  if (!s) {
    return (
      <Panel title="How members rate their sessions">
        {quality.isError ? (
          <ErrorState
            title="We couldn’t load the ratings"
            description="The rest of this page loaded. Try again to see them."
            onRetry={() => void quality.refetch()}
          />
        ) : (
          <PanelSkeleton />
        )}
      </Panel>
    );
  }
  return (
    <>
      <Panel title="How members rate their sessions" padded>
        {s.averageRating === null ? (
          <p className="text-sm text-muted-foreground">
            An average shows once {s.minRespondents} different people have rated
            a session, so nobody can be singled out.
          </p>
        ) : (
          <>
            <p className="text-3xl font-semibold tabular-nums">
              {s.averageRating.toFixed(1)}{" "}
              <span className="text-base font-normal text-muted-foreground">
                out of 5
              </span>
            </p>
            <p className="mt-1 text-sm text-muted-foreground">
              From {plural(s.respondents ?? 0, "person", "people")} and{" "}
              {plural(s.totalResponses ?? 0, "rated session")}.
              {s.averageRating30d !== null &&
                ` In the last 30 days: ${s.averageRating30d.toFixed(1)}.`}
            </p>
          </>
        )}
      </Panel>
      {(s.byExpert.length > 0 || s.expertsSuppressed > 0) && (
        <Panel title="By expert">
          <PanelRows>
            {s.byExpert.map((expert) => (
              <PanelRow
                key={expert.expertProfileId}
                title={expert.name ?? "Expert"}
                detail={
                  expert.respondents === null
                    ? `Shows once ${s.minRespondents} people have rated`
                    : plural(expert.respondents, "person", "people")
                }
                status={
                  expert.average !== null && (
                    <span className="text-sm font-semibold tabular-nums">
                      {expert.average.toFixed(1)}
                    </span>
                  )
                }
              />
            ))}
            {s.expertsSuppressed > 0 && (
              <PanelRow
                title={plural(s.expertsSuppressed, "more expert")}
                detail="Too few ratings to show. We wait for enough that nobody can be singled out."
              />
            )}
          </PanelRows>
        </Panel>
      )}
    </>
  );
}

function Programs({
  orgId,
  programs,
  seesMoney,
  opens,
}: Readonly<{
  orgId: string;
  programs: ProgramUse[];
  seesMoney: boolean;
  opens: boolean;
}>) {
  return (
    <Panel title="Programs" count={programs.length}>
      {programs.length === 0 ? (
        <EmptyState
          className="px-5"
          title="No programs yet"
          description="What each program was used for shows here."
        />
      ) : (
        <PanelRows>
          {programs.map((p) => {
            const detail = [
              plural(p.engagementsUsed, "session"),
              p.overageCount > 0 && `${p.overageCount} past the limit`,
            ]
              .filter(Boolean)
              .join(" · ");
            const spent = seesMoney && (
              <span className="text-sm font-semibold tabular-nums">
                {rupees(p.utilizedPaise)}
              </span>
            );
            return opens ? (
              <LinkRow
                key={p.programId}
                href={`/dashboard/organization/${orgId}/programs/${p.programId}`}
                title={p.name}
                detail={detail}
              >
                {spent}
              </LinkRow>
            ) : (
              <PanelRow
                key={p.programId}
                title={p.name}
                detail={detail}
                status={spent}
              />
            );
          })}
        </PanelRows>
      )}
    </Panel>
  );
}

export function AnalyticsPageClient({ orgId }: Readonly<{ orgId: string }>) {
  const { can, canSponsor, orgName } = useOrgRole(orgId);
  const { allowed } = useRequireOrgAccess(orgId, {
    permission: "operations.read",
  });
  const report = useQuery({
    queryKey: ["org-analytics", orgId],
    queryFn: async () =>
      (await read(`/api/organizations/${orgId}/analytics`)) as OrgReport,
    enabled: allowed,
  });

  if (!allowed) return null;

  const seesMoney = can("billing.read");
  const data = report.data;
  const months = data?.monthlySeries ?? [];
  const programs = data?.programBreakdown ?? [];
  const nothing =
    programs.length === 0 && months.every((m) => m.engagementsCount === 0);

  const body = () => {
    if (report.isError && !data) {
      return (
        <ErrorState
          title="We couldn’t load the report"
          description="This isn’t an empty report. Check your connection and try again."
          onRetry={() => void report.refetch()}
        />
      );
    }
    if (!data) return <PanelSkeleton />;
    return (
      <>
        {canSponsor && nothing && (
          <Panel>
            <EmptyState
              className="px-5"
              title="Nothing to report yet"
              description="Sessions and spending on your programs show here once there are some."
            />
          </Panel>
        )}
        {canSponsor && !nothing && (
          <>
            <Panel title="Sessions booked on programs" padded>
              <MonthBars
                label="Sessions booked each month"
                points={months.map((m) => ({
                  month: m.month,
                  value: m.engagementsCount,
                }))}
              />
            </Panel>
            {seesMoney && (
              <Panel title="Spending on programs" padded>
                <MonthBars
                  label="Spending each month"
                  points={months.map((m) => ({
                    month: m.month,
                    value: m.spendPaise,
                  }))}
                  short={compact}
                  full={rupees}
                />
              </Panel>
            )}
            <Programs
              orgId={orgId}
              programs={programs}
              seesMoney={seesMoney}
              opens={can("programs.read")}
            />
          </>
        )}
        {can("quality.read") && <Ratings orgId={orgId} />}
        <Panel title="Who’s here">
          <PanelRows>
            {data.members.byRole.map((r) => (
              <PanelRow
                key={r.role}
                title={MEMBER_ROLE_LABEL[r.role]}
                status={
                  <span className="text-sm font-semibold tabular-nums">
                    {r.count.toLocaleString("en-IN")}
                  </span>
                }
              />
            ))}
          </PanelRows>
        </Panel>
      </>
    );
  };

  return (
    <>
      <DashboardHeader
        title="Reports"
        description={`How ${orgName} uses Familiarise, over the last six months.`}
        actions={
          data && (
            <Button
              variant="outline"
              className="min-h-10"
              onClick={() =>
                download(orgId, reportCsv(months, programs, seesMoney))
              }
            >
              Download CSV
            </Button>
          )
        }
      />
      <DashboardContent>{body()}</DashboardContent>
    </>
  );
}
