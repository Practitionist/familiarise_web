"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";

import { OrgLicenceDialog } from "@/components/dashboard/backoffice/organizations/OrgLicenceDialog";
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

const PER: Record<string, string> = {
  MONTHLY: "a month",
  QUARTERLY: "every three months",
  ANNUAL: "a year",
};

type Licence = NonNullable<
  NonNullable<OrgDetail["billingAccount"]>["subscription"]
>;

function licenceWords(licence: Licence | null | undefined, currency: string) {
  if (!licence) return "None";
  const paise =
    licence.model === "FLAT_FEE"
      ? licence.flatFeePaise
      : licence.ratePerSeatPaise;
  const each = licence.model === "PER_SEAT" ? " for each person" : "";
  const fee =
    paise === null
      ? "No fee"
      : `${formatCurrencyAmount(paise, currency)}${each} ${PER[licence.cycle]}`;
  return licence.contract.status === "ACTIVE" ? fee : `${fee}, ended`;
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
  const router = useRouter();
  const [composerOpen, setComposerOpen] = useState(false);
  const [licenceOpen, setLicenceOpen] = useState(false);
  const tax = org.taxInfo;
  const licence = org.billingAccount?.subscription;
  const changing =
    org.billingAccount?.fundingSource === "LICENSE" &&
    licence?.contract.status === "ACTIVE";
  // A new one can follow a licence whose contract is over; the server decides.
  const over =
    licence?.contract.status === "EXPIRED" ||
    licence?.contract.status === "TERMINATED";
  const canLicence =
    org.billingAccount !== null &&
    org.canSponsor &&
    org.status === "ACTIVE" &&
    (changing || !licence || over);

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
            { label: "Business check", value: <KybState org={org} /> },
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
              label: "Pays for members",
              value: yesNo(org.canSponsor),
              hint: "Pays for its members' sessions",
            },
            {
              label: "Has its own experts",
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
            <div className="flex flex-wrap gap-2">
              {canLicence && (
                <Button variant="outline" onClick={() => setLicenceOpen(true)}>
                  {changing ? "Change licence fee" : "Set up licence"}
                </Button>
              )}
              <Button variant="outline" onClick={() => setComposerOpen(true)}>
                Create invoice
              </Button>
            </div>
          ) : undefined
        }
      >
        <KeyValueList
          items={[
            { label: "Funding", value: orgFundingLabel(org.billingAccount) },
            {
              label: "Licence",
              value: licenceWords(
                licence,
                org.billingAccount?.currency ?? "INR",
              ),
            },
            { label: "Billing email", value: org.billingEmail ?? "Not set" },
            {
              label: "Terms",
              value: `Within ${org.paymentTermsDays} days${org.requiresPO ? ", purchase order required" : ""}`,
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

      {licenceOpen && (
        <OrgLicenceDialog
          orgId={org.id}
          current={
            changing && licence
              ? {
                  contractId: licence.contractId,
                  model: licence.model,
                  cycle: licence.cycle,
                  feePaise:
                    licence.model === "FLAT_FEE"
                      ? licence.flatFeePaise
                      : licence.ratePerSeatPaise,
                }
              : null
          }
          requiresPO={org.requiresPO}
          purchaseOrders={org.purchaseOrders}
          onClose={() => setLicenceOpen(false)}
        />
      )}

      {org.billingAccount && (
        <InvoiceComposer
          // What is owed changes with every invoice, and the form starts from it.
          key={org.openLicence.map((r) => r.from.getTime()).join()}
          orgId={org.id}
          paymentTermsDays={org.paymentTermsDays}
          owedOnly={org.status === "SUSPENDED" ? org.openLicence : undefined}
          onIssued={() => router.refresh()}
          licenceContractId={org.billingAccount.subscription?.contractId}
          open={composerOpen}
          onOpenChange={setComposerOpen}
        />
      )}
    </>
  );
}
