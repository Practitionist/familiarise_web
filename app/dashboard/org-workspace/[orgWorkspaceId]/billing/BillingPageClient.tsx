"use client";

/**
 * Spend: what the organisations this person owns owe and hold. Paying happens
 * on each organisation's own Billing page.
 */

import { EmptyState } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { Facts } from "@/components/dashboard/form/parts";
import {
  DashboardContent,
  DashboardHeader,
} from "@/components/dashboard/PageScaffold";
import { Panel, PanelRows } from "@/components/dashboard/Panel";
import { PanelSkeleton } from "@/components/dashboard/PanelSkeleton";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { rupees } from "@/lib/dashboard/org-commerce/days";
import { FUNDING_SOURCE_LABEL, orgStatusLabel } from "@/lib/labels/org-labels";

import { formatCurrencyTotals } from "../currency-totals";
import {
  useWorkspaceBilling,
  type WorkspaceBillingPerOrgRow,
} from "../hooks/useWorkspaceBilling";
import { OrgRow } from "../OrgRows";

const organisations = (n: number) =>
  `${n} ${n === 1 ? "organisation" : "organisations"}`;

function Figure({ paise, label }: Readonly<{ paise: number; label: string }>) {
  return (
    <span className="block sm:text-right">
      <span className="block text-sm font-semibold tabular-nums">
        {rupees(paise)}
      </span>
      <span className="block text-xs text-muted-foreground">{label}</span>
    </span>
  );
}

function Row({ org }: Readonly<{ org: WorkspaceBillingPerOrgRow }>) {
  const wallet = org.fundingSource === "WALLET";
  const owes = org.outstandingPaise > 0;
  let figure = null;
  if (owes) figure = <Figure paise={org.outstandingPaise} label="to pay" />;
  else if (wallet) {
    figure = <Figure paise={org.walletBalancePaise} label="in the wallet" />;
  }
  return (
    <OrgRow
      href={`/dashboard/organization/${org.organizationId}/billing`}
      name={org.organizationName}
      detail={[
        org.fundingSource
          ? FUNDING_SOURCE_LABEL[org.fundingSource]
          : "Doesn’t pay for sessions",
        org.outstandingCount > 0 && `${org.outstandingCount} unpaid`,
        owes && wallet && `${rupees(org.walletBalancePaise)} in the wallet`,
      ]
        .filter(Boolean)
        .join(" · ")}
      aside={
        <>
          {org.organizationStatus !== "ACTIVE" && (
            <StatusBadge
              label={orgStatusLabel(org.organizationStatus)}
              tone="neutral"
              size="sm"
            />
          )}
          {figure}
        </>
      }
    />
  );
}

export function BillingPageClient({
  orgWorkspaceId,
}: Readonly<{ orgWorkspaceId: string }>) {
  const { data, isError, refetch } = useWorkspaceBilling(orgWorkspaceId);

  const body = () => {
    if (isError && !data) {
      return (
        <ErrorState
          title="We couldn’t load Spend"
          description="This isn’t a zero balance. Check your connection and try again."
          onRetry={() => void refetch()}
        />
      );
    }
    if (!data) return <PanelSkeleton />;
    const { summary, perOrg } = data;
    if (perOrg.length === 0) {
      return (
        <Panel>
          <EmptyState
            className="px-5"
            title="Nothing to show yet"
            description="Invoices and wallets of the organisations you own show here."
          />
        </Panel>
      );
    }
    const open = perOrg.filter((o) => o.organizationStatus === "ACTIVE");
    const closed = perOrg.filter((o) => o.organizationStatus !== "ACTIVE");
    return (
      <>
        <Facts
          items={[
            {
              label: "To pay",
              value: formatCurrencyTotals(summary.outstandingByCurrency),
              hint: organisations(
                open.filter((o) => o.outstandingPaise > 0).length,
              ),
            },
            {
              label: "In wallets",
              value: formatCurrencyTotals(summary.walletByCurrency),
              hint: organisations(
                open.filter((o) => o.fundingSource === "WALLET").length,
              ),
            },
            {
              label: "Members",
              value: summary.totalActiveMembers.toLocaleString("en-IN"),
              hint: organisations(summary.activeOrgs),
            },
          ]}
        />
        {open.length > 0 && (
          <Panel title="By organisation">
            <PanelRows>
              {open.map((o) => (
                <Row key={o.organizationId} org={o} />
              ))}
            </PanelRows>
          </Panel>
        )}
        {closed.length > 0 && (
          <Panel title="Not open, and left out of the totals">
            <PanelRows>
              {closed.map((o) => (
                <Row key={o.organizationId} org={o} />
              ))}
            </PanelRows>
          </Panel>
        )}
      </>
    );
  };

  return (
    <>
      <DashboardHeader
        title="Spend"
        description="What the organisations you own owe and hold."
      />
      <DashboardContent>{body()}</DashboardContent>
    </>
  );
}
