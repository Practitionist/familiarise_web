"use client";

import Link from "next/link";
import { useState } from "react";

import { OrgLifecycleActions } from "@/components/dashboard/backoffice/organizations/OrgLifecycleActions";
import { OrgSsoProviders } from "@/components/dashboard/backoffice/organizations/OrgSsoProviders";
import { KeyValueList, Section } from "@/components/dashboard/Section";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { InvoiceComposer } from "@/components/organization/billing/InvoiceComposer";
import { Button } from "@/components/ui/button";
import type { OrgDetail } from "@/lib/backoffice/org-detail";
import { OperatorTime } from "@/lib/time/operator-time";
import { humanizeEnum } from "@/lib/ui/tone";
import { formatCurrencyAmount } from "@/utils/formatting";

import { orgFundingLabel } from "./organization-columns";

const yesNo = (allowed: boolean) => (allowed ? "Yes" : "No");

function LastRejected({ org }: Readonly<{ org: OrgDetail }>) {
  if (!org.verificationRejectedAt) return "Never";
  return (
    <>
      <OperatorTime value={org.verificationRejectedAt} kind="date" />:{" "}
      {org.verificationReason ?? "no reason recorded"}
    </>
  );
}

function KybState({ org }: Readonly<{ org: OrgDetail }>) {
  const verifiedAt = org.kybVerification?.kybVerifiedAt;
  if (!verifiedAt) return "Not verified";
  return (
    <>
      Verified <OperatorTime value={verifiedAt} kind="date" />
    </>
  );
}

function gstinWords(tax: OrgDetail["taxInfo"]) {
  if (!tax?.gstin) return "Not given";
  return `${tax.gstin} (${humanizeEnum(tax.gstRegStatus)}, state ${tax.gstStateCode ?? "unknown"})`;
}

function WalletBalance({ org }: Readonly<{ org: OrgDetail }>) {
  const account = org.billingAccount;
  if (!account || account.walletBalancePaise === null) return "No wallet";
  return formatCurrencyAmount(account.walletBalancePaise, account.currency);
}

/** How many invoices are overdue, linked to the Invoices tab when any is. */
function OverdueInvoices({
  count,
  invoicesHref,
}: Readonly<{ count: number; invoicesHref: string }>) {
  if (count === 0) return "None";
  return (
    <Link
      href={invoicesHref}
      className="font-medium text-foreground underline underline-offset-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {count === 1 ? "1 invoice" : `${count} invoices`}
    </Link>
  );
}

/**
 * The organisation at a glance: verification with the lifecycle actions, what
 * it is, billing with the wallet and overdue invoices, and its SSO providers.
 */
export function OrgOverviewTab({
  org,
  invoicesHref,
}: Readonly<{
  org: OrgDetail;
  /** The page's own Invoices tab. */
  invoicesHref: string;
}>) {
  const [composerOpen, setComposerOpen] = useState(false);
  const tax = org.taxInfo;

  return (
    <>
      <Section
        title="Verification"
        variant="card"
        actions={<OrgLifecycleActions org={org} />}
      >
        <KeyValueList
          items={[
            {
              label: "Submitted",
              value: (
                <OperatorTime
                  value={org.verificationSubmittedAt}
                  kind="date"
                  fallback="Never"
                />
              ),
            },
            { label: "Last rejected", value: <LastRejected org={org} /> },
            { label: "KYB", value: <KybState org={org} /> },
            { label: "Legal name", value: tax?.legalName ?? "Not given" },
            { label: "GSTIN", value: gstinWords(tax) },
            {
              label: "PAN",
              value: tax?.panLast4 ? `Ending ${tax.panLast4}` : "Not given",
            },
          ]}
        />
      </Section>

      <Section title="Organisation" variant="card">
        <KeyValueList
          items={[
            {
              label: "Sponsor",
              value: yesNo(org.canSponsor),
              hint: "Pays for its members' sessions",
            },
            {
              label: "Host",
              value: yesNo(org.canHost),
              hint: "Has experts who earn through it",
            },
            {
              label: "Created",
              value: <OperatorTime value={org.createdAt} kind="date" />,
            },
          ]}
        />
      </Section>

      <Section
        title="Billing"
        variant="card"
        actions={
          org.billingAccount ? (
            <Button variant="outline" onClick={() => setComposerOpen(true)}>
              Create invoice
            </Button>
          ) : undefined
        }
      >
        <KeyValueList
          items={[
            { label: "Funding", value: orgFundingLabel(org.billingAccount) },
            { label: "Billing email", value: org.billingEmail ?? "Not set" },
            {
              label: "Terms",
              value: `Net ${org.paymentTermsDays}${org.requiresPO ? ", purchase order required" : ""}`,
            },
            { label: "Wallet balance", value: <WalletBalance org={org} /> },
            {
              label: "Wallet spend",
              value: org.walletFrozen ? (
                <StatusBadge label="Frozen" tone="critical" />
              ) : (
                "Open"
              ),
            },
            {
              label: "Overdue invoices",
              value: (
                <OverdueInvoices
                  count={org.counts.overdueInvoices}
                  invoicesHref={invoicesHref}
                />
              ),
            },
          ]}
        />
      </Section>

      <OrgSsoProviders
        orgId={org.id}
        providers={org.ssoProviders}
        enforced={org.ssoSettings?.enforceSSO ?? false}
      />

      {org.billingAccount && (
        <InvoiceComposer
          orgId={org.id}
          paymentTermsDays={org.paymentTermsDays}
          licenceContractId={org.billingAccount.subscription?.contractId}
          open={composerOpen}
          onOpenChange={setComposerOpen}
        />
      )}
    </>
  );
}
