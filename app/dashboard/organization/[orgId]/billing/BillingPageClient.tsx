"use client";

/**
 * Billing: one tab for each thing the organisation's own way of paying uses,
 * with invoices, purchase orders and card disputes beside it. The tab is in the
 * address, and the values old links carry still open the right one.
 */
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";

import { TableSkeleton } from "@/components/dashboard/DashboardSkeletons";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { Note } from "@/components/dashboard/form/parts";
import { LinkTabs } from "@/components/dashboard/LinkTabs";
import {
  DashboardContent,
  DashboardHeader,
} from "@/components/dashboard/PageScaffold";
import { AskUsDialog } from "@/components/dashboard/shared/support/AskUsDialog";
import { Button } from "@/components/ui/button";
import {
  fetchOrgDetails,
  orgDetailsQueryKey,
} from "@/lib/api/organizations/org-details";
import { rupees } from "@/lib/dashboard/org-commerce/days";
import { orgApi } from "@/lib/dashboard/org-commerce/request";
import type { OrgReceivablesPayload } from "@/lib/data/org-receivables";
import { isInvoiced } from "@/lib/payments/org-funded";
import { DisputesPanel } from "../disputes/DisputesPanel";
import { PurchaseOrdersPanel } from "../purchase-orders/PurchaseOrdersPanel";
import { MemberSpendPanel } from "../reimbursements/MemberSpendPanel";
import { useOrgRole, useRequireOrgAccess } from "../useOrgRole";
import { AccruedUsagePanel } from "./AccruedUsagePanel";
import { billingKey, fetchBilling, type BillingSummary } from "./billing-api";
import { HOW_YOU_PAY } from "./billing-words";
import { InvoicesPanel } from "./InvoicesPanel";
import { LicensePanel } from "./LicensePanel";
import { TopUpsPanel } from "./TopUpsPanel";
import { PaymentsHeld } from "./PaymentsHeld";
import { WalletTab } from "./WalletTab";

export type BillingTab =
  | "wallet"
  | "licence"
  | "member-spend"
  | "invoices"
  | "usage"
  | "purchase-orders"
  | "disputes";

/** The tabs this organisation and reader have, the way it pays first. */
export function billingTabs(
  summary: Pick<BillingSummary, "fundingSource" | "memberPaid">,
  charges: OrgReceivablesPayload | null,
  can: (surface: "purchaseOrders.read" | "disputes.read") => boolean,
): { value: BillingTab; label: string }[] {
  const { fundingSource, memberPaid } = summary;
  const invoiced = fundingSource === "INVOICE";
  // A wallet shortfall or a licence's extra sessions are charged here too.
  const owes = (charges?.outstandingPaise ?? 0) !== 0;
  const tabs: (false | { value: BillingTab; label: string })[] = [
    fundingSource === "WALLET" && { value: "wallet", label: "Wallet" },
    fundingSource === "LICENSE" && { value: "licence", label: "Licence" },
    fundingSource === "PERSONAL" &&
      memberPaid && { value: "member-spend", label: "To pay back" },
    { value: "invoices", label: "Invoices" },
    (invoiced || owes) && { value: "usage", label: "Not invoiced yet" },
    fundingSource !== "PERSONAL" &&
      memberPaid && { value: "member-spend", label: "To pay back" },
    can("purchaseOrders.read") && {
      value: "purchase-orders",
      label: "Purchase orders",
    },
    can("disputes.read") && { value: "disputes", label: "Card disputes" },
  ];
  return tabs.filter((t) => t !== false);
}

/** Money or bookings held up, or credit waiting, for the whole organisation, whichever tab is open. */
function Held({
  orgId,
  summary,
  status,
  onAsk,
}: Readonly<{
  orgId: string;
  summary: BillingSummary;
  status: string | undefined;
  onAsk: () => void;
}>) {
  const { can } = useOrgRole(orgId);
  const ask = (
    <Button
      variant="outline"
      className="min-h-10 bg-background"
      onClick={onAsk}
    >
      Ask us
    </Button>
  );
  return (
    <>
      <PaymentsHeld
        walletFrozen={summary.walletFrozen}
        dunningSuspended={summary.dunningSuspended}
        walletHeldPaise={summary.walletHeldPaise}
        walletPracticePaise={summary.walletPracticePaise}
        disputePause={summary.disputePause}
        fundingSource={summary.fundingSource}
        help={ask}
      />
      {status === "SUSPENDED" && (
        <Note action={ask}>
          <strong className="font-semibold">
            This organisation is suspended.
          </strong>{" "}
          You can still pay invoices, and add the address or purchase order an
          invoice needs. Paying doesn’t lift the suspension, so ask us about
          that. Adding money is off until then.
        </Note>
      )}
      {summary.unusedCreditPaise > 0 && (
        <Note>
          <strong className="font-semibold">
            {rupees(summary.unusedCreditPaise)} credit
          </strong>
          {isInvoiced(summary.fundingSource)
            ? ", used on your next invoice."
            : ". No next invoice will use it, so we’ll send it back by bank transfer, less anything you still owe on invoices."}
        </Note>
      )}
      {summary.walletLeftPaise > 0 && (
        <Note action={can("billing.manage") && ask}>
          <strong className="font-semibold">
            {rupees(summary.walletLeftPaise)} came back to your old wallet.
          </strong>{" "}
          It’s yours. Ask us to return it, or go back to paying from the wallet.
        </Note>
      )}
    </>
  );
}

export function BillingPageClient({
  orgId,
  receivables = null,
}: Readonly<{ orgId: string; receivables?: OrgReceivablesPayload | null }>) {
  const { can, isLoading: roleLoading } = useOrgRole(orgId);
  const { allowed } = useRequireOrgAccess(orgId, {
    permission: "billing.read",
    canSponsor: true,
  });
  const router = useRouter();
  const asked = useSearchParams().get("tab");
  const [asking, setAsking] = useState<"invoice" | "question" | null>(null);

  const summary = useQuery({
    queryKey: billingKey(orgId),
    queryFn: () => fetchBilling(orgId),
    enabled: allowed,
  });
  const org = useQuery({
    queryKey: orgDetailsQueryKey(orgId),
    queryFn: () => fetchOrgDetails(orgId),
    staleTime: 60_000,
  }).data?.organization;

  const base = `/dashboard/organization/${orgId}/billing`;
  // A saved link to the old section of the page opens the tab it became.
  useEffect(() => {
    if (window.location.hash === "#accrued-usage") {
      router.replace(`${base}?tab=usage`);
    }
  }, [router, base]);

  if (!allowed) return null;

  const pays = can("billing.manage");
  const orgName = org?.name ?? "our organisation";
  const data = summary.data;
  const tabs = data
    ? billingTabs(data, receivables, can)
    : ([] as ReturnType<typeof billingTabs>);
  // The old "Wallet & licence" tab held whichever of the two applied, and the
  // wallet's payments are a page of the Wallet tab.
  let wanted = asked;
  if (asked === "wallet" && data?.fundingSource === "LICENSE") {
    wanted = "licence";
  } else if (asked === "top-ups") wanted = "wallet";
  const tab = tabs.find((t) => t.value === wanted) ?? tabs[0];
  const hrefOf = (value: BillingTab) =>
    value === tabs[0]?.value ? base : `${base}?tab=${value}`;

  const panel = () => {
    if (summary.isError && !data) {
      return (
        <ErrorState
          title="We couldn’t load Billing"
          description="Your invoices and money are safe, and this isn’t a zero balance. Check your connection and try again."
          onRetry={() => void summary.refetch()}
        />
      );
    }
    if (!data || !tab) return <TableSkeleton />;
    switch (tab.value) {
      case "wallet":
        return asked === "top-ups" ? (
          <TopUpsPanel orgId={orgId} />
        ) : (
          <WalletTab
            orgId={orgId}
            frozen={data.walletFrozen}
            orgStatus={org?.status}
          />
        );
      case "licence":
        return <LicensePanel contract={data.licenseContract} />;
      case "member-spend":
        return <MemberSpendPanel orgId={orgId} />;
      case "usage":
        return <AccruedUsagePanel receivables={receivables} />;
      case "purchase-orders":
        return <PurchaseOrdersPanel orgId={orgId} />;
      case "disputes":
        return <DisputesPanel orgId={orgId} />;
      case "invoices":
        return (
          <InvoicesPanel
            orgId={orgId}
            summary={data}
            canPay={pays}
            orgStatus={org?.status}
          />
        );
    }
  };

  return (
    <>
      <DashboardHeader
        title="Billing"
        description={
          data?.fundingSource
            ? HOW_YOU_PAY[data.fundingSource]
            : "What this organisation pays for."
        }
        actions={
          <>
            <Button asChild variant="outline" className="min-h-10">
              <a href={orgApi(orgId, "billing-account/invoices/export")}>
                Download CSV
              </a>
            </Button>
            {pays && (
              <Button
                variant="outline"
                className="min-h-10"
                onClick={() => setAsking("invoice")}
              >
                Ask for an invoice
              </Button>
            )}
          </>
        }
      />
      {tab && (
        <LinkTabs
          current={hrefOf(tab.value)}
          tabs={tabs.map((t) => ({ label: t.label, href: hrefOf(t.value) }))}
        />
      )}
      <DashboardContent>
        {!roleLoading && !pays && (
          <p className="text-sm text-muted-foreground">
            You can look at everything here. Paying needs an owner or finance.
          </p>
        )}
        {data && (
          <Held
            orgId={orgId}
            summary={data}
            status={org?.status}
            onAsk={() => setAsking("question")}
          />
        )}
        {panel()}
        {pays && (
          <p className="text-sm text-muted-foreground">
            Want to pay another way?{" "}
            <Link
              href={`/dashboard/organization/${orgId}/settings/billing`}
              className="font-medium text-foreground underline underline-offset-4"
            >
              See how you can change it
            </Link>
          </p>
        )}
      </DashboardContent>
      {asking && (
        <AskUsDialog
          about={
            can("supportCases.billing.manage")
              ? { organizationId: orgId }
              : null
          }
          onClose={() => setAsking(null)}
          {...(asking === "invoice"
            ? {
                title: "Ask for an invoice",
                description:
                  "Our team makes it and emails your billing address.",
                subject: `Invoice request for ${orgName}`,
                fields: [
                  {
                    key: "covers",
                    label: "What should it cover?",
                    placeholder: "For example, sessions from 1 to 15 January",
                  },
                  {
                    key: "po",
                    label: "Purchase order number",
                    optional: true,
                    short: true,
                  },
                ],
              }
            : {
                title: "Ask us about billing",
                description: "We’ll reply in Help & support.",
                subject: `Billing question from ${orgName}`,
                fields: [
                  { key: "question", label: "What do you want to ask?" },
                ],
              })}
        />
      )}
    </>
  );
}
