"use client";

import Link from "next/link";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { PersonLink } from "@/components/dashboard/backoffice/PersonLink";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import type { ResponsiveColumn } from "@/components/ui/responsive-table";
import type { OrganizationListItem } from "@/lib/backoffice/people-list-schemas";
import {
  ORG_NEEDS_ACTION_REASON,
  orgStatus,
  type OrgNeedsActionReason,
} from "@/lib/labels/backoffice-labels";
import { FUNDING_SOURCE_LABEL } from "@/lib/labels/org-labels";
import { OperatorTime } from "@/lib/time/operator-time";
import { formatCurrencyAmount } from "@/utils/formatting";

type NeedsAction = NonNullable<OrganizationListItem["needsAction"]>;

const NONE = <span className="text-muted-foreground">—</span>;

/** How an organisation pays, in words. */
export function orgFundingLabel(
  billingAccount: Pick<
    NonNullable<OrganizationListItem["billingAccount"]>,
    "fundingSource"
  > | null,
): string {
  return billingAccount
    ? FUNDING_SOURCE_LABEL[billingAccount.fundingSource]
    : "No billing account";
}

function OwnerCell({ org }: Readonly<{ org: OrganizationListItem }>) {
  const { basePath, can } = useBackofficeCapability();
  if (!org.owner) {
    return <span className="text-muted-foreground">No owner</span>;
  }
  return (
    <PersonLink
      person={org.owner}
      basePath={basePath}
      canOpenUsers={can("users.read")}
    />
  );
}

function WalletCell({ org }: Readonly<{ org: OrganizationListItem }>) {
  const account = org.billingAccount;
  if (!account || account.walletBalancePaise === null) return NONE;
  return formatCurrencyAmount(account.walletBalancePaise, account.currency);
}

const invoiceCount = (count: number) =>
  count === 1 ? "1 invoice" : `${count} invoices`;

/** What each reason adds beside its badge: which providers, how many invoices. */
const REASON_DETAIL: Record<
  OrgNeedsActionReason,
  (needs: NeedsAction) => string | null
> = {
  SSO_APPROVAL: (needs) =>
    needs.pendingSso
      .map(
        (provider) => `${provider.providerId} (${provider.domains.join(", ")})`,
      )
      .join("; "),
  WALLET_FROZEN: () => null,
  INVOICE_OVERDUE: (needs) => invoiceCount(needs.overdueInvoices),
};

/** Why the organisation is in the Needs action view, one line per reason. */
function WhyCell({ org }: Readonly<{ org: OrganizationListItem }>) {
  const { basePath, can } = useBackofficeCapability();
  const needs = org.needsAction;
  if (!needs) return NONE;
  return (
    <ul className="space-y-1">
      {needs.reasons.map((reason) => {
        const detail = REASON_DETAIL[reason](needs);
        return (
          <li key={reason} className="flex flex-wrap items-center gap-2">
            <StatusBadge {...ORG_NEEDS_ACTION_REASON[reason]} size="sm" />
            {detail && (
              <span className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                {detail}
              </span>
            )}
          </li>
        );
      })}
      {org.awaitingVerification && can("users.verify") && (
        <li>
          <Link
            href={`${basePath}/verification?tab=organizations`}
            className="text-xs text-foreground underline underline-offset-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            Also awaiting verification
          </Link>
        </li>
      )}
    </ul>
  );
}

const NAME: ResponsiveColumn<OrganizationListItem> = {
  key: "name",
  header: "Organisation",
  primary: true,
  cell: (org) => <span className="font-medium">{org.name}</span>,
};

const OWNER: ResponsiveColumn<OrganizationListItem> = {
  key: "owner",
  header: "Owner",
  cell: (org) => <OwnerCell org={org} />,
};

/** Every organisation: who owns it, how it pays and when it last booked. */
export const ALL_ORGANIZATION_COLUMNS: ResponsiveColumn<OrganizationListItem>[] =
  [
    NAME,
    OWNER,
    {
      key: "members",
      header: "Members",
      className: "tabular-nums",
      cell: (org) => org._count.orgMemberships,
    },
    {
      key: "funding",
      header: "Funding",
      cell: (org) => orgFundingLabel(org.billingAccount),
    },
    {
      key: "wallet",
      header: "Wallet balance",
      className: "tabular-nums",
      cell: (org) => <WalletCell org={org} />,
    },
    {
      key: "lastBooking",
      header: "Last booking",
      className: "whitespace-nowrap text-sm text-muted-foreground",
      cell: (org) => (
        <OperatorTime value={org.lastBookingAt} kind="date" fallback="Never" />
      ),
    },
    {
      key: "status",
      header: "Status",
      cell: (org) => <StatusBadge {...orgStatus(org.status)} />,
    },
  ];

/** Organisations waiting on an operator, each with why. */
export const NEEDS_ACTION_COLUMNS: ResponsiveColumn<OrganizationListItem>[] = [
  NAME,
  OWNER,
  { key: "why", header: "Why", cell: (org) => <WhyCell org={org} /> },
  {
    key: "status",
    header: "Status",
    cell: (org) => <StatusBadge {...orgStatus(org.status)} />,
  },
];
