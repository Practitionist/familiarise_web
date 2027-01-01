"use client";

/**
 * The Overview of the finance role: late invoices and payouts waiting on them,
 * the latest invoices, the money rows of the log and the money figures. Finance
 * reads no operations data, so every block comes from the finance routes.
 */
import { LinkRow } from "@/components/dashboard/LinkRow";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";

import { EmptyState } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { Panel, PanelLink, PanelRows } from "@/components/dashboard/Panel";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import {
  deriveActionCenter,
  type OrgActivationSnapshot,
  type OrgViewer,
} from "@/lib/enterprise/org-activation";
import { formatInvoiceDate } from "@/lib/time/invoice-date";
import { useViewerZone } from "@/lib/time/use-viewer-zone";
import type { OrgStatus } from "@prisma/client";

import { fetchBilling } from "../billing/billing-api";
import { invoiceStatusBadge } from "../billing/billing-words";
import { PaymentsHeld } from "../billing/PaymentsHeld";
import { evidenceItems } from "./own-needs";
import {
  fetchAuditRows,
  fetchEvidence,
  fetchLateInvoices,
  fetchLatestInvoices,
  fetchPayouts,
  type OverviewInvoice,
} from "./overview-queries";
import {
  Columns,
  FiguresPanel,
  Needs,
  OverviewLoading,
  OverviewPage,
  RecentChanges,
  rupees,
  type FigureRow,
} from "./OverviewParts";

function invoiceLine(invoice: OverviewInvoice): string {
  if (invoice.paidAt) {
    const how = invoice.settledByCreditNote ? "Settled" : "Paid";
    return `${how} ${formatInvoiceDate(invoice.paidAt)}`;
  }
  if (invoice.dueDate) return `Due ${formatInvoiceDate(invoice.dueDate)}`;
  return "Not sent yet";
}

function InvoicesPanel({
  invoices,
  href,
}: Readonly<{ invoices: OverviewInvoice[]; href: string }>) {
  return (
    <Panel
      title="Invoices"
      action={<PanelLink href={href}>All invoices</PanelLink>}
    >
      {invoices.length === 0 ? (
        <EmptyState
          className="px-5"
          title="No invoices yet"
          description="Your first invoice shows here at the end of the first month with bookings."
        />
      ) : (
        <PanelRows>
          {invoices.map((invoice) => (
            <LinkRow
              key={invoice.id}
              href={`${href}/invoices/${invoice.id}`}
              title={invoice.invoiceNumber}
              detail={invoiceLine(invoice)}
            >
              <span className="flex items-center justify-between gap-3">
                <span className="text-sm font-semibold tabular-nums">
                  {rupees(invoice.totalPaise)}
                </span>
                <StatusBadge {...invoiceStatusBadge(invoice)} />
              </span>
            </LinkRow>
          ))}
        </PanelRows>
      )}
    </Panel>
  );
}

export function FinanceOverview({
  orgId,
  orgName,
  status,
  viewer,
}: Readonly<{
  orgId: string;
  orgName: string;
  status: OrgStatus;
  viewer: OrgViewer;
}>) {
  const { zone } = useViewerZone();
  const base = `/dashboard/organization/${orgId}`;
  const billing = useQuery({
    queryKey: ["org-billing", orgId],
    queryFn: () => fetchBilling(orgId),
    enabled: viewer.canSponsor,
  });
  const latest = useQuery({
    queryKey: ["org-overview-invoices", orgId],
    queryFn: () => fetchLatestInvoices(orgId),
    enabled: viewer.canSponsor,
  });
  const late = useQuery({
    queryKey: ["org-overview-late-invoices", orgId],
    queryFn: () => fetchLateInvoices(orgId),
    enabled: viewer.canSponsor,
  });
  const payouts = useQuery({
    queryKey: ["org-overview-payouts", orgId],
    queryFn: () => fetchPayouts(orgId),
    enabled: viewer.canHost,
  });
  const changes = useQuery({
    queryKey: ["org-overview-audit", orgId],
    queryFn: () => fetchAuditRows(orgId),
  });
  const evidence = useQuery({
    queryKey: ["org-overview-evidence", orgId],
    queryFn: () => fetchEvidence(orgId),
  });

  const description = `What ${orgName} owes, holds and earns.`;
  if (
    (viewer.canSponsor && billing.isPending) ||
    (viewer.canHost && payouts.isPending)
  ) {
    return (
      <OverviewPage description={description}>
        <OverviewLoading />
      </OverviewPage>
    );
  }

  const snapshot: OrgActivationSnapshot = {
    status,
    canSponsor: viewer.canSponsor,
    canHost: viewer.canHost,
    memberCount: 0,
    activeProgramCount: 0,
    activeAssignmentCount: 0,
    hasContract: false,
    buyerAddressComplete: true,
    pastDueInvoiceCount: late.data?.count ?? 0,
    overdueInvoice: late.data?.oldest ?? null,
    contractExpiringSoonCount: 0,
    pendingOverageCount: 0,
    pendingOveragePaise: 0,
    stuckPayoutCount: 0,
    walletBalancePaise: null,
    walletMinBalancePaise: null,
    payoutsAwaitingApproval: payouts.data?.awaiting ?? null,
  };
  const needs = [
    ...deriveActionCenter(snapshot, orgId, viewer, { zone }),
    ...evidenceItems(evidence.data ?? [], orgId, zone),
  ];

  const figures: FigureRow[] = [];
  const figure = (label: string, value: string, hint: string, path: string) =>
    figures.push({ label, value, hint, href: `${base}/${path}` });
  if (billing.data) {
    const { outstanding, pendingCharges, monthToDate } = billing.data;
    const lateCount = late.data?.count ?? 0;
    figure(
      "Unpaid",
      rupees(outstanding.amount),
      `${outstanding.invoiceCount} ${outstanding.invoiceCount === 1 ? "invoice" : "invoices"}${lateCount > 0 ? `, ${lateCount} late` : ""}`,
      "billing?tab=invoices",
    );
    if (pendingCharges) {
      figure(
        "Not on an invoice yet",
        rupees(pendingCharges.amount),
        `${pendingCharges.paymentCount} bookings`,
        "billing?tab=usage",
      );
    }
    figure(
      "Spent this month",
      rupees(monthToDate.net),
      "After refunds",
      "billing",
    );
  }
  if (payouts.data) {
    const { pendingPaise, totalPaidPaise, counts } = payouts.data.stats;
    const moving =
      (counts.PENDING ?? 0) + (counts.APPROVED ?? 0) + (counts.PROCESSING ?? 0);
    figure(
      "On its way to your bank",
      rupees(pendingPaise),
      `${moving} ${moving === 1 ? "payout" : "payouts"}`,
      "payouts",
    );
    figure(
      "Paid out so far",
      rupees(totalPaidPaise),
      "After tax deducted (TDS)",
      "payouts",
    );
  }

  const failed = [billing, payouts, latest].filter((read) => read.isError);

  return (
    <OverviewPage description={description}>
      {billing.data && (
        <PaymentsHeld
          walletFrozen={billing.data.walletFrozen}
          dunningSuspended={billing.data.dunningSuspended}
          walletHeldPaise={billing.data.walletHeldPaise}
          walletPracticePaise={billing.data.walletPracticePaise}
          disputePause={billing.data.disputePause}
          fundingSource={billing.data.fundingSource}
          help={
            <Button
              asChild
              variant="outline"
              className="min-h-10 bg-background"
            >
              <Link href="/dashboard/go/auto/support">Ask us</Link>
            </Button>
          }
        />
      )}
      {failed.length > 0 && (
        <ErrorState
          title="Couldn’t load your money figures"
          description="This is a loading problem, not a zero balance."
          onRetry={() => failed.forEach((read) => void read.refetch())}
        />
      )}
      <Columns side={<FiguresPanel title="At a glance" rows={figures} />}>
        <Needs items={needs} incomplete={late.isError || evidence.isError} />
        {viewer.canSponsor && latest.data && (
          <InvoicesPanel invoices={latest.data} href={`${base}/billing`} />
        )}
        <RecentChanges
          rows={changes.data}
          logHref={`${base}/audit`}
          isError={changes.isError}
          onRetry={() => void changes.refetch()}
        />
      </Columns>
    </OverviewPage>
  );
}
