"use client";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import type { ResponsiveColumn } from "@/components/ui/responsive-table";
import type { User360Case } from "@/lib/backoffice/user-360-schemas";
import { caseStatus } from "@/lib/labels/backoffice-labels";
import { OperatorTime } from "@/lib/time/operator-time";

import { SectionTable } from "./SectionTable";
import { casesListHref, type User360Person } from "./user-360-links";
import { useUser360Section } from "./useUser360Section";

const COLUMNS: ResponsiveColumn<User360Case>[] = [
  {
    key: "title",
    header: "Case",
    primary: true,
    cell: (c) => `${c.referenceNumber ?? c.id.slice(0, 8)} · ${c.title}`,
  },
  {
    key: "status",
    header: "Status",
    cell: (c) => <StatusBadge {...caseStatus(c.status)} />,
  },
  {
    key: "when",
    header: "Opened",
    cell: (c) => <OperatorTime value={c.createdAt} />,
  },
];

/** The ten most recent cases the person raised; a row opens the case in the Support inbox. */
export function CasesTab({
  userId,
  person,
}: Readonly<{ userId: string; person: User360Person }>) {
  const { basePath, can } = useBackofficeCapability();
  const cases = useUser360Section(userId, "cases");
  const canOpenCases = can("tickets.manage");
  return (
    <SectionTable<User360Case>
      columns={COLUMNS}
      rows={cases.data?.rows ?? []}
      getRowId={(c) => c.id}
      getRowHref={
        canOpenCases ? (c) => `${basePath}/support/c_${c.id}` : undefined
      }
      isLoading={cases.isPending}
      isError={cases.isError}
      onRetry={() => void cases.refetch()}
      emptyTitle="No cases"
      seeAll={
        canOpenCases
          ? {
              label: "See all in Support",
              href: casesListHref(basePath, person),
            }
          : null
      }
    />
  );
}
