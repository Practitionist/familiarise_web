"use client";

/**
 * "All organizations" home (#1527 §7.4) — the portfolio facet.
 *
 *   1. Figures — orgs you own, their active members, and what they owe and
 *      hold, one total per currency (never a mixed-currency sum).
 *   2. Every active organization you belong to, grouped by your role in it;
 *      the rest sit in a collapsed "Not active (N)" group, as on Spend.
 *   3. "New organization" — the create wizard inside this same chrome.
 *
 * The server page SSR-prefetches the org list and the billing roll-up under
 * the same query keys used below, so first paint needs no fetch.
 */

import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { Building2, Plus } from "lucide-react";
import type { FundingSource, MemberRole, OrgStatus } from "@prisma/client";

import {
  DashboardHeader,
  DashboardContent,
} from "@/components/dashboard/PageScaffold";
import { Stat, StatRow, StatSkeleton } from "@/components/dashboard/Stat";
import { Section } from "@/components/dashboard/Section";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { DataCardSkeleton } from "@/components/dashboard/DataCard";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import {
  deriveCapabilityKind,
  CAPABILITY_LABEL,
  FUNDING_SOURCE_LABEL,
  MEMBER_ROLE_LABEL,
} from "@/lib/labels/org-labels";
import { ORG_STATUS } from "@/lib/labels/backoffice-labels";
import { formatCurrencyAmount } from "@/utils/formatting";
import { useWorkspaceBilling } from "../hooks/useWorkspaceBilling";
import { formatCurrencyTotals } from "../currency-totals";
import { NotActiveGroup } from "../NotActiveGroup";

interface OrgMembershipRow {
  membershipId: string;
  role: MemberRole;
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

/** Group order: the roles that run an org first. */
const ROLE_ORDER: MemberRole[] = [
  "OWNER",
  "MAINTAINER",
  "BILLING_ADMIN",
  "MANAGER",
  "SUPPORT",
  "EXPERT",
  "LEARNER",
];

async function fetchOrgs(): Promise<{ data: OrgMembershipRow[] }> {
  const res = await fetch("/api/organizations");
  if (!res.ok) throw new Error("Failed to load organizations");
  return res.json();
}

function formatWalletSuffix(
  funding: string,
  walletBalancePaise: number | null,
  currency: string,
): string {
  if (funding !== "WALLET") return "";
  if (walletBalancePaise !== null) {
    return ` · ${formatCurrencyAmount(walletBalancePaise, currency)}`;
  }
  return " · not yet funded";
}

function OrgCard({ row }: Readonly<{ row: OrgMembershipRow }>) {
  const org = row.organization;
  const kind = deriveCapabilityKind(org.canSponsor, org.canHost);
  const funding = org.billingAccount?.fundingSource ?? null;
  const walletBalancePaise = org.billingAccount?.walletBalancePaise ?? null;
  const minBalancePaise = org.billingAccount?.minBalancePaise ?? null;
  const currency = org.billingAccount?.currency ?? "INR";
  const isLowWallet =
    funding === "WALLET" &&
    walletBalancePaise !== null &&
    minBalancePaise !== null &&
    walletBalancePaise < minBalancePaise;
  return (
    // The bare org route lands each role on its own page.
    <Link
      href={`/dashboard/organization/${org.id}`}
      className="block rounded-xl border border-border bg-card p-4 transition-colors hover:border-foreground/30"
    >
      <div className="flex items-center gap-3">
        <Avatar className="h-10 w-10 rounded-lg">
          <AvatarImage
            src={org.logo ?? undefined}
            alt={org.name}
            className="object-cover"
          />
          <AvatarFallback className="rounded-lg bg-muted text-muted-foreground">
            <Building2 className="h-5 w-5" />
          </AvatarFallback>
        </Avatar>
        <div className="min-w-0">
          <p className="truncate font-medium">{org.name}</p>
          <p className="truncate text-xs text-muted-foreground">{org.slug}</p>
        </div>
      </div>
      <div className="mt-3 flex flex-wrap gap-2">
        <StatusBadge {...ORG_STATUS[org.status]} size="sm" />
        <Badge variant="secondary">{CAPABILITY_LABEL[kind]}</Badge>
        {funding && (
          <Badge variant="outline">
            {FUNDING_SOURCE_LABEL[funding]}
            {formatWalletSuffix(funding, walletBalancePaise, currency)}
          </Badge>
        )}
        {isLowWallet && (
          <StatusBadge label="Low wallet balance" tone="caution" size="sm" />
        )}
      </div>
    </Link>
  );
}

export function HomePageClient({ orgWorkspaceId }: { orgWorkspaceId: string }) {
  const orgs = useQuery({
    queryKey: ["org-workspace-orgs"],
    queryFn: fetchOrgs,
  });
  // Shared with the Spend page under one query key — see useWorkspaceBilling.
  const rollup = useWorkspaceBilling(orgWorkspaceId);
  const summary = rollup.data?.summary;
  const createHref = `/dashboard/org-workspace/${orgWorkspaceId}/create`;

  const rows = orgs.data?.data ?? [];
  const inactiveRows = rows.filter((r) => r.organization.status !== "ACTIVE");
  const groups = ROLE_ORDER.map((role) => ({
    role,
    rows: rows.filter(
      (r) => r.role === role && r.organization.status === "ACTIVE",
    ),
  })).filter((g) => g.rows.length > 0);

  let figures: React.ReactNode;
  if (rollup.isError) {
    figures = (
      <ErrorState
        title="Couldn't load your totals"
        onRetry={() => void rollup.refetch()}
      />
    );
  } else if (rollup.isLoading || !summary) {
    figures = (
      <StatRow columns={4}>
        <StatSkeleton />
        <StatSkeleton />
        <StatSkeleton />
        <StatSkeleton />
      </StatRow>
    );
  } else {
    figures = (
      <StatRow columns={4}>
        <Stat
          label="Organizations you own"
          value={summary.activeOrgs}
          hint={
            summary.inactiveOrgs > 0
              ? `active; ${summary.inactiveOrgs} not active`
              : undefined
          }
        />
        <Stat
          label="Active members"
          value={summary.totalActiveMembers.toLocaleString("en-IN")}
        />
        <Stat
          label="Outstanding"
          value={formatCurrencyTotals(summary.outstandingByCurrency)}
          tone={
            summary.outstandingByCurrency.some((t) => t.paise > 0)
              ? "warning"
              : "neutral"
          }
        />
        <Stat
          label="Wallet balances"
          value={formatCurrencyTotals(summary.walletByCurrency)}
        />
      </StatRow>
    );
  }

  let list: React.ReactNode;
  if (orgs.isLoading) {
    list = (
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
        <DataCardSkeleton />
        <DataCardSkeleton />
        <DataCardSkeleton />
      </div>
    );
  } else if (orgs.isError) {
    list = (
      <ErrorState
        title="Couldn't load your organizations"
        onRetry={() => void orgs.refetch()}
      />
    );
  } else if (rows.length === 0) {
    list = (
      <EmptyState
        icon={Building2}
        title="No organizations yet"
        description="Create one to invite your team and start booking."
        action={
          <Button asChild size="sm">
            <Link href={createHref}>Create your first organization</Link>
          </Button>
        }
      />
    );
  } else {
    list = (
      <>
        {groups.map((g) => (
          <Section
            key={g.role}
            title={`${MEMBER_ROLE_LABEL[g.role]} (${g.rows.length})`}
          >
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
              {g.rows.map((row) => (
                <OrgCard key={row.membershipId} row={row} />
              ))}
            </div>
          </Section>
        ))}
        {inactiveRows.length > 0 && (
          <NotActiveGroup count={inactiveRows.length}>
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
              {inactiveRows.map((row) => (
                <OrgCard key={row.membershipId} row={row} />
              ))}
            </div>
          </NotActiveGroup>
        )}
      </>
    );
  }

  return (
    <>
      <DashboardHeader
        title="All organizations"
        description="Every organization you belong to, and what the ones you own owe and hold."
        actions={
          <Button asChild size="sm">
            <Link href={createHref}>
              <Plus className="mr-1 h-4 w-4" /> New organization
            </Link>
          </Button>
        }
      />
      <DashboardContent>
        {figures}
        {list}
      </DashboardContent>
    </>
  );
}
