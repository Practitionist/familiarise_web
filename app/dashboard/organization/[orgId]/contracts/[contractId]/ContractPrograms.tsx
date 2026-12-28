"use client";

/** The programs that sit on one contract. */
import { useQuery } from "@tanstack/react-query";

import { EmptyState } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { LinkRow } from "@/components/dashboard/LinkRow";
import { Panel, PanelRows } from "@/components/dashboard/Panel";
import { PanelSkeleton } from "@/components/dashboard/PanelSkeleton";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import {
  fetchPrograms,
  isEnded,
  programsKey,
} from "../../programs/program-api";
import { formOf } from "../../programs/program-form";
import { gives, peopleCount, STATE } from "../../programs/program-words";

export function ContractPrograms({
  orgId,
  contractId,
}: Readonly<{ orgId: string; contractId: string }>) {
  const programs = useQuery({
    queryKey: programsKey(orgId),
    queryFn: () => fetchPrograms(orgId),
  });
  const rows = (programs.data ?? []).filter(
    (p) => p.contractId === contractId && !isEnded(p),
  );
  const body = () => {
    if (programs.isError && !programs.data) {
      return (
        <ErrorState
          title="Couldn’t load the programs"
          onRetry={() => void programs.refetch()}
        />
      );
    }
    if (!programs.data) return <PanelSkeleton />;
    if (rows.length === 0) {
      return (
        <EmptyState
          className="px-5"
          title="No program is running on it"
          description="Programs you create on this contract are listed here."
        />
      );
    }
    return (
      <PanelRows>
        {rows.map((p) => (
          <LinkRow
            key={p.id}
            href={`/dashboard/organization/${orgId}/programs/${p.id}`}
            title={p.name}
            detail={`${gives(formOf(p))} · ${peopleCount(p.utilization?.activeAssignments ?? 0)}`}
          >
            <StatusBadge
              label={STATE[p.status][0]}
              tone={STATE[p.status][1]}
              size="sm"
            />
          </LinkRow>
        ))}
      </PanelRows>
    );
  };
  return (
    <Panel
      title="Programs on it"
      count={programs.data ? rows.length : undefined}
    >
      {body()}
    </Panel>
  );
}
