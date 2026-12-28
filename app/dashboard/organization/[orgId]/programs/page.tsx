"use client";

import { ChevronRight } from "lucide-react";
import Link from "next/link";
import { use, useState } from "react";
import { useQuery } from "@tanstack/react-query";

import { TableSkeleton } from "@/components/dashboard/DashboardSkeletons";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { FilterChips } from "@/components/dashboard/FilterChips";
import {
  DashboardContent,
  DashboardHeader,
} from "@/components/dashboard/PageScaffold";
import { Panel, PanelRows } from "@/components/dashboard/Panel";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { UsageMeter } from "@/components/dashboard/UsageMeter";
import { Button } from "@/components/ui/button";
import { useOrgRole, useRequireOrgAccess } from "../useOrgRole";
import {
  fetchPrograms,
  isEnded,
  programsKey,
  type ListedProgram,
} from "./program-api";
import { peopleCount, STATE, summaryLine, usageOf } from "./program-words";

function ProgramRow({
  program,
  href,
}: Readonly<{ program: ListedProgram; href: string }>) {
  const usage = program.status === "ACTIVE" ? usageOf(program) : null;
  const people = program.utilization?.activeAssignments ?? 0;
  const [label, tone] = STATE[program.status];
  return (
    <li>
      <Link
        href={href}
        className="flex min-h-[60px] flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3 hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:flex-nowrap sm:px-5"
      >
        <span className="min-w-0 flex-1 basis-full sm:basis-0">
          <span className="block break-words text-sm font-medium">
            {program.name}
          </span>
          <span className="block break-words text-[13px] leading-5 text-muted-foreground">
            {summaryLine(program)}
          </span>
        </span>
        <span className="min-w-0 flex-1 sm:w-44 sm:flex-none">
          {usage && <UsageMeter {...usage} />}
        </span>
        <span className="flex min-w-[104px] flex-col items-end gap-1">
          <StatusBadge label={label} tone={tone} size="sm" />
          <span className="text-xs text-muted-foreground">
            {people ? peopleCount(people) : "Nobody on it"}
          </span>
        </span>
        <ChevronRight
          className="h-4 w-4 shrink-0 text-muted-foreground"
          aria-hidden
        />
      </Link>
    </li>
  );
}

export default function OrgProgramsPage({
  params,
}: Readonly<{ params: Promise<{ orgId: string }> }>) {
  const { orgId } = use(params);
  const { can, orgName, orgActive } = useOrgRole(orgId);
  const { allowed } = useRequireOrgAccess(orgId, {
    permission: "programs.read",
    canSponsor: true,
  });
  const [show, setShow] = useState<"running" | "ended">("running");
  const programs = useQuery({
    queryKey: programsKey(orgId),
    queryFn: () => fetchPrograms(orgId),
    enabled: allowed,
  });

  if (!allowed) return null;

  const base = `/dashboard/organization/${orgId}`;
  const all = programs.data ?? [];
  const ended = show === "ended";
  const rows = all.filter((p) => isEnded(p) === ended);
  const canCreate = can("programs.manage") && orgActive;
  const newProgram = (
    <Button asChild className="min-h-10">
      <Link href={`${base}/programs/new`}>New program</Link>
    </Button>
  );

  const body = () => {
    if (programs.isError && !programs.data) {
      return (
        <ErrorState
          title="We couldn’t load programs"
          description="Your programs are safe. Check your connection and try again."
          onRetry={() => void programs.refetch()}
        />
      );
    }
    if (!programs.data) return <TableSkeleton />;
    if (all.length === 0) {
      return (
        <Panel>
          <EmptyState
            className="px-5"
            title="No programs yet"
            description="A program decides what people get, like 2 sessions a month. It needs an active contract first."
            action={
              can("contracts.manage") && orgActive ? (
                <Button asChild variant="outline" className="min-h-10">
                  <Link href={`${base}/contracts`}>See contracts</Link>
                </Button>
              ) : undefined
            }
          />
        </Panel>
      );
    }
    return (
      <>
        <FilterChips
          label="Show"
          value={show}
          onChange={setShow}
          options={[
            { value: "running", label: "In use and paused" },
            { value: "ended", label: "Ended" },
          ]}
        />
        <Panel
          title={ended ? "Ended programs" : "Programs"}
          count={rows.length}
        >
          {rows.length === 0 ? (
            <EmptyState
              className="px-5"
              title={ended ? "No program has ended" : "No program is running"}
              description={
                ended
                  ? "Ended and replaced programs are listed here."
                  : "Ended programs are under Ended."
              }
            />
          ) : (
            <PanelRows>
              {rows.map((p) => (
                <ProgramRow
                  key={p.id}
                  program={p}
                  href={`${base}/programs/${p.id}`}
                />
              ))}
            </PanelRows>
          )}
        </Panel>
        {ended && rows.length > 0 && (
          <p className="text-sm text-muted-foreground">
            Ended programs are kept so past bookings and invoices still add up.
          </p>
        )}
      </>
    );
  };

  return (
    <>
      <DashboardHeader
        title="Programs"
        description={`What ${orgName} pays for, and for whom.`}
        actions={canCreate && newProgram}
      />
      <DashboardContent>{body()}</DashboardContent>
    </>
  );
}
