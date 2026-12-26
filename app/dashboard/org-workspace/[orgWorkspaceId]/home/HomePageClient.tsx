"use client";

/**
 * "All organisations": what needs the owner first, then every organisation this
 * person belongs to. One that isn't active is listed apart from the rest.
 */

import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import type { FundingSource, OrgRole, OrgStatus } from "@prisma/client";

import { EmptyState } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import {
  DashboardContent,
  DashboardHeader,
} from "@/components/dashboard/PageScaffold";
import { Panel, PanelRow, PanelRows } from "@/components/dashboard/Panel";
import { PanelSkeleton } from "@/components/dashboard/PanelSkeleton";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import { rupees } from "@/lib/dashboard/org-commerce/days";
import { ORG_STATUS } from "@/lib/labels/backoffice-labels";
import {
  FUNDING_SOURCE_LABEL,
  MEMBER_ROLE_LABEL,
} from "@/lib/labels/org-labels";

import {
  useWorkspaceBilling,
  type WorkspaceBillingPerOrgRow,
} from "../hooks/useWorkspaceBilling";
import { OrgRow } from "../OrgRows";

interface OrgMembershipRow {
  orgMembershipId: string;
  role: OrgRole;
  status: string;
  organization: {
    id: string;
    name: string;
    slug: string;
    logo: string | null;
    status: OrgStatus;
    canSponsor: boolean;
    canHost: boolean;
    billingAccount: {
      fundingSource: FundingSource;
      walletBalancePaise: number | null;
      minBalancePaise?: number | null;
      currency: string;
    } | null;
  };
}

async function fetchOrgs(): Promise<{ data: OrgMembershipRow[] }> {
  const res = await fetch("/api/organizations");
  if (!res.ok) throw new Error("Failed to load organizations");
  return res.json();
}

type Money = WorkspaceBillingPerOrgRow | undefined;

/** Something the owner can act on: a late invoice, or a wallet below its mark. */
function needsOf(rows: OrgMembershipRow[], money: Map<string, Money>) {
  return rows.flatMap(({ organization: org }) => {
    const owed = money.get(org.id);
    if (!owed) return [];
    const base = `/dashboard/organization/${org.id}/billing`;
    const needs = [];
    if (owed.overdueCount > 0) {
      needs.push({
        key: `${org.id}-late`,
        title: `${org.name} has a late invoice`,
        detail: `${rupees(owed.outstandingPaise)} to pay`,
        href: base,
        action: "Pay it",
      });
    }
    const account = org.billingAccount;
    const mark = account?.minBalancePaise ?? null;
    if (
      account?.fundingSource === "WALLET" &&
      account.walletBalancePaise !== null &&
      mark !== null &&
      account.walletBalancePaise < mark
    ) {
      needs.push({
        key: `${org.id}-low`,
        title: `${org.name} is running low`,
        detail: `${rupees(account.walletBalancePaise)} left in the wallet`,
        href: base,
        action: "Add money",
      });
    }
    return needs;
  });
}

function moneyBadge(owed: Money, fundingSource: FundingSource | null) {
  if (!owed) return null;
  if (owed.outstandingPaise > 0) {
    return (
      <StatusBadge
        label={`${rupees(owed.outstandingPaise)} to pay`}
        tone={owed.overdueCount > 0 ? "critical" : "caution"}
        size="sm"
      />
    );
  }
  return (
    fundingSource === "WALLET" && (
      <StatusBadge
        label={`${rupees(owed.walletBalancePaise)} in the wallet`}
        tone="neutral"
        size="sm"
      />
    )
  );
}

function Organisations({
  title,
  rows,
  money,
  closed = false,
}: Readonly<{
  title: string;
  rows: OrgMembershipRow[];
  money: Map<string, Money>;
  closed?: boolean;
}>) {
  if (rows.length === 0) return null;
  return (
    <Panel title={title} count={rows.length}>
      <PanelRows>
        {rows.map((row) => {
          const org = row.organization;
          const owed = money.get(org.id);
          const funding = org.billingAccount?.fundingSource ?? null;
          return (
            <OrgRow
              key={row.orgMembershipId}
              // The bare org route lands each role on its own page.
              href={`/dashboard/organization/${org.id}`}
              name={org.name}
              logo={org.logo}
              detail={[
                MEMBER_ROLE_LABEL[row.role],
                owed &&
                  `${owed.activeMembers.toLocaleString("en-IN")} ${owed.activeMembers === 1 ? "member" : "members"}`,
                owed && funding && FUNDING_SOURCE_LABEL[funding],
              ]
                .filter(Boolean)
                .join(" · ")}
              aside={
                closed ? (
                  <StatusBadge {...ORG_STATUS[org.status]} size="sm" />
                ) : (
                  moneyBadge(owed, funding)
                )
              }
            />
          );
        })}
      </PanelRows>
    </Panel>
  );
}

export function HomePageClient({
  orgWorkspaceId,
}: Readonly<{ orgWorkspaceId: string }>) {
  const orgs = useQuery({
    queryKey: ["org-workspace-orgs"],
    queryFn: fetchOrgs,
  });
  // Shared with the Spend page under one query key — see useWorkspaceBilling.
  const rollup = useWorkspaceBilling(orgWorkspaceId);
  const createHref = `/dashboard/org-workspace/${orgWorkspaceId}/create`;
  const create = (
    <Button asChild className="min-h-10">
      <Link href={createHref}>New organisation</Link>
    </Button>
  );

  const rows = orgs.data?.data ?? [];
  const money = new Map<string, Money>(
    (rollup.data?.perOrg ?? []).map((o) => [o.organizationId, o]),
  );
  const open = rows.filter((r) => r.organization.status === "ACTIVE");
  const owned = open.filter((r) => r.role === "OWNER");
  const needs = needsOf(owned, money);

  const body = () => {
    if (orgs.isError && !orgs.data) {
      return (
        <ErrorState
          title="We couldn’t load your organisations"
          description="Check your connection and try again."
          onRetry={() => void orgs.refetch()}
        />
      );
    }
    if (!orgs.data) return <PanelSkeleton />;
    if (rows.length === 0) {
      return (
        <Panel>
          <EmptyState
            className="px-5"
            title="No organisations yet"
            description="Create one for your college or company, then invite people."
            action={create}
          />
        </Panel>
      );
    }
    return (
      <>
        {rollup.isError && !rollup.data && (
          <Panel>
            <ErrorState
              title="We couldn’t load what your organisations owe and hold"
              description="This isn’t a zero balance. Try again to see it."
              onRetry={() => void rollup.refetch()}
            />
          </Panel>
        )}
        {needs.length > 0 && (
          <Panel title="Needs you" count={needs.length}>
            <PanelRows>
              {needs.map((need) => (
                <PanelRow
                  key={need.key}
                  title={need.title}
                  detail={need.detail}
                  actions={
                    <Button asChild variant="outline" className="min-h-10">
                      <Link href={need.href}>{need.action}</Link>
                    </Button>
                  }
                />
              ))}
            </PanelRows>
          </Panel>
        )}
        <Organisations title="You own" rows={owned} money={money} />
        <Organisations
          title="You’re a member"
          rows={open.filter((r) => r.role !== "OWNER")}
          money={money}
        />
        <Organisations
          title="Not open"
          rows={rows.filter((r) => r.organization.status !== "ACTIVE")}
          money={money}
          closed
        />
      </>
    );
  };

  return (
    <>
      <DashboardHeader
        title="All organisations"
        description="Every organisation you belong to."
        actions={rows.length > 0 && create}
      />
      <DashboardContent>{body()}</DashboardContent>
    </>
  );
}
