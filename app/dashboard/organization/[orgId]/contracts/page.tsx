"use client";

import Link from "next/link";
import { use, useState } from "react";
import { useQuery } from "@tanstack/react-query";

import { TableSkeleton } from "@/components/dashboard/DashboardSkeletons";
import { EmptyState, NoResults } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { FilterBar } from "@/components/dashboard/FilterBar";
import { Note } from "@/components/dashboard/form/parts";
import { LinkRow } from "@/components/dashboard/LinkRow";
import {
  DashboardContent,
  DashboardHeader,
} from "@/components/dashboard/PageScaffold";
import { Panel, PanelRows } from "@/components/dashboard/Panel";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import {
  dayAndMonth,
  daysUntil,
  termLabel,
} from "@/lib/dashboard/org-commerce/days";
import { useOrgRole, useRequireOrgAccess } from "../useOrgRole";
import { contractsKey, fetchContracts, type Contract } from "./contract-api";
import { howYouPay, programCount, replacedBy, STATE } from "./contract-words";

const ENDING_SOON_DAYS = 30;

const STATUSES: Record<string, Contract["status"][]> = {
  force: ["ACTIVE"],
  draft: ["DRAFT"],
  ended: ["EXPIRED", "TERMINATED"],
};

function lineFor(c: Contract) {
  const parts = [howYouPay(c)];
  if (c.supersededByContractId) parts.push(`replaced by ${replacedBy(c)}`);
  else parts.push(programCount(c.programs.length));
  if (c.purchaseOrder) {
    parts.push(`purchase order ${c.purchaseOrder.poNumber}`);
  }
  return parts.join(" · ");
}

export default function OrgContractsPage({
  params,
}: Readonly<{ params: Promise<{ orgId: string }> }>) {
  const { orgId } = use(params);
  const { can, orgActive } = useOrgRole(orgId);
  const { allowed } = useRequireOrgAccess(orgId, {
    permission: "contracts.read",
    canSponsor: true,
  });
  const [status, setStatus] = useState("any");
  const contracts = useQuery({
    queryKey: contractsKey(orgId),
    queryFn: () => fetchContracts(orgId),
    enabled: allowed,
  });

  if (!allowed) return null;

  const base = `/dashboard/organization/${orgId}/contracts`;
  const manages = can("contracts.manage") && orgActive;
  const all = contracts.data ?? [];
  const rows = all.filter(
    (c) => status === "any" || STATUSES[status].includes(c.status),
  );
  const ending = all.find(
    (c) =>
      c.status === "ACTIVE" &&
      !c.autoRenew &&
      c.effectiveTo !== null &&
      daysUntil(c.effectiveTo) >= 0 &&
      daysUntil(c.effectiveTo) <= ENDING_SOON_DAYS,
  );
  const newContract = (
    <Button asChild className="min-h-10">
      <Link href={`${base}/new`}>New contract</Link>
    </Button>
  );

  const body = () => {
    if (contracts.isError && !contracts.data) {
      return (
        <ErrorState
          title="We couldn’t load contracts"
          description="Your contracts are safe. Check your connection and try again."
          onRetry={() => void contracts.refetch()}
        />
      );
    }
    if (!contracts.data) return <TableSkeleton />;
    if (all.length === 0) {
      return (
        <Panel>
          <EmptyState
            className="px-5"
            title="No contracts yet"
            description="Your terms, dates and programs show here. A first program needs a contract."
            action={manages ? newContract : undefined}
          />
        </Panel>
      );
    }
    return (
      <>
        {ending?.effectiveTo && (
          <Note
            action={
              manages && (
                <Button asChild variant="outline" className="min-h-10">
                  <Link href={`${base}/${ending.id}/renew`}>Renew</Link>
                </Button>
              )
            }
          >
            <strong className="font-semibold">
              Your contract ends in {daysUntil(ending.effectiveTo)} days, on{" "}
              {dayAndMonth(ending.effectiveTo)}.
            </strong>{" "}
            It has {programCount(ending.programs.length)} on it and won’t renew
            by itself.
          </Note>
        )}
        <Panel title="Contracts" count={rows.length}>
          <FilterBar
            className="border-b border-border px-4 py-3 sm:px-5"
            selects={[
              {
                key: "status",
                label: "Status",
                value: status,
                onChange: setStatus,
                options: [
                  { value: "any", label: "Any status" },
                  { value: "force", label: "In force" },
                  { value: "draft", label: "Draft" },
                  { value: "ended", label: "Ended" },
                ],
              },
            ]}
          />
          {rows.length === 0 ? (
            <NoResults />
          ) : (
            <PanelRows>
              {rows.map((c) => (
                <LinkRow
                  key={c.id}
                  href={`${base}/${c.id}`}
                  title={termLabel(c)}
                  detail={lineFor(c)}
                >
                  <StatusBadge
                    label={STATE[c.status][0]}
                    tone={STATE[c.status][1]}
                    size="sm"
                  />
                </LinkRow>
              ))}
            </PanelRows>
          )}
        </Panel>
      </>
    );
  };

  return (
    <>
      <DashboardHeader
        title="Contracts"
        description="What you’ve agreed with Familiarise. Programs and invoices sit under a contract."
        actions={manages && newContract}
      />
      <DashboardContent>{body()}</DashboardContent>
    </>
  );
}
