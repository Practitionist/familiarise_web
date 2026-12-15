/**
 * The Organizations list: what its search matches, the organisations waiting
 * on an operator, and the row the list route sends. Pure: no Prisma client.
 */

import type { Prisma } from "@prisma/client";

import type { OrganizationListItemInput } from "@/lib/backoffice/people-list-schemas";
import { OVERDUE_ORG_INVOICE_WHERE } from "@/lib/backoffice/queue-predicates";
import type { OrgNeedsActionReason } from "@/lib/labels/backoffice-labels";
import { withSettlementCurrency } from "@/lib/payments/settlement-currency";
import { providerDomains } from "@/lib/sso/domains";

/** The member who owns an organisation: an active OWNER membership. */
export const ORG_OWNER_WHERE = {
  role: "OWNER",
  status: "ACTIVE",
} satisfies Prisma.OrgMembershipWhereInput;

/** A provider that signs nobody in until an operator approves it. */
export const PENDING_SSO_PROVIDER_WHERE = {
  domainVerified: false,
} satisfies Prisma.SsoProviderWhereInput;

/**
 * Organisations waiting on an operator: an SSO provider to approve, an overdue
 * invoice, or a frozen wallet. A freeze is the latest event of its billing
 * account, so the caller reads the frozen accounts and passes their ids.
 */
export function orgNeedsActionWhere(
  frozenBillingAccountIds: readonly string[],
): Prisma.OrganizationWhereInput {
  const or: Prisma.OrganizationWhereInput[] = [
    { ssoProviders: { some: PENDING_SSO_PROVIDER_WHERE } },
    { invoices: { some: OVERDUE_ORG_INVOICE_WHERE } },
  ];
  if (frozenBillingAccountIds.length > 0) {
    or.push({ billingAccountId: { in: [...frozenBillingAccountIds] } });
  }
  return { OR: or };
}

const contains = (value: string) => ({
  contains: value,
  mode: "insensitive" as const,
});

/** The list's search: name, slug, billing email, a claimed domain, GSTIN, or an owner's email. */
export function orgSearchWhere(search: string): Prisma.OrganizationWhereInput {
  return {
    OR: [
      { name: contains(search) },
      { slug: contains(search) },
      { billingEmail: contains(search) },
      { domainClaims: { some: { domain: contains(search) } } },
      { taxInfo: { is: { gstin: contains(search) } } },
      {
        orgMemberships: {
          some: { ...ORG_OWNER_WHERE, user: { email: contains(search) } },
        },
      },
    ],
  };
}

const oldestFirst = [{ createdAt: "asc" as const }, { id: "asc" as const }];

/** One list row: the owner, the latest booking, and what waits on an operator, in the same statement. */
export const ORG_LIST_SELECT = {
  id: true,
  name: true,
  slug: true,
  status: true,
  billingEmail: true,
  createdAt: true,
  verificationRejectedAt: true,
  billingAccount: {
    select: {
      id: true,
      fundingSource: true,
      walletBalancePaise: true,
    },
  },
  orgMemberships: {
    where: ORG_OWNER_WHERE,
    orderBy: oldestFirst,
    take: 1,
    select: { user: { select: { id: true, name: true, email: true } } },
  },
  appointments: {
    where: { deletedAt: null },
    orderBy: [{ createdAt: "desc" }, { id: "asc" }],
    take: 1,
    select: { createdAt: true },
  },
  ssoProviders: {
    where: PENDING_SSO_PROVIDER_WHERE,
    orderBy: oldestFirst,
    select: { providerId: true, issuer: true, domain: true },
  },
  _count: {
    select: {
      orgMemberships: true,
      invoices: { where: OVERDUE_ORG_INVOICE_WHERE },
    },
  },
} satisfies Prisma.OrganizationSelect;

type OrgListPayload = Prisma.OrganizationGetPayload<{
  select: typeof ORG_LIST_SELECT;
}>;
type BillingAccountPayload = NonNullable<OrgListPayload["billingAccount"]>;

/** The client returns BigInt paise as `number` (lib/prisma.ts); Prisma's payload type still says bigint. */
export type OrgListRow = Omit<OrgListPayload, "billingAccount"> & {
  billingAccount:
    | (Omit<BillingAccountPayload, "walletBalancePaise"> & {
        walletBalancePaise: number | null;
      })
    | null;
};

/** Each reason a row is in the Needs action view, read off the same predicates as its where. */
export function orgNeedsActionReasons(
  row: Pick<OrgListRow, "ssoProviders" | "billingAccount" | "_count">,
  frozenBillingAccountIds: ReadonlySet<string>,
): OrgNeedsActionReason[] {
  const reasons: OrgNeedsActionReason[] = [];
  if (row.ssoProviders.length > 0) reasons.push("SSO_APPROVAL");
  if (
    row.billingAccount &&
    frozenBillingAccountIds.has(row.billingAccount.id)
  ) {
    reasons.push("WALLET_FROZEN");
  }
  if (row._count.invoices > 0) reasons.push("INVOICE_OVERDUE");
  return reasons;
}

/** Mirrors ORG_AWAITING_VERIFICATION_WHERE for a row already read. */
const awaitsVerification = (
  row: Pick<OrgListRow, "status" | "verificationRejectedAt">,
) =>
  row.status === "PENDING_VERIFICATION" && row.verificationRejectedAt === null;

/**
 * The row the list sends. `frozenBillingAccountIds` is given only for the
 * Needs action view, which is the only one that names its reasons.
 */
export function toOrgListItem(
  row: OrgListRow,
  frozenBillingAccountIds: ReadonlySet<string> | null,
): OrganizationListItemInput {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    status: row.status,
    billingEmail: row.billingEmail,
    createdAt: row.createdAt.toISOString(),
    billingAccount:
      row.billingAccount && withSettlementCurrency(row.billingAccount),
    owner: row.orgMemberships.at(0)?.user ?? null,
    lastBookingAt: row.appointments.at(0)?.createdAt.toISOString() ?? null,
    awaitingVerification: awaitsVerification(row),
    _count: { orgMemberships: row._count.orgMemberships },
    needsAction: frozenBillingAccountIds && {
      reasons: orgNeedsActionReasons(row, frozenBillingAccountIds),
      pendingSso: row.ssoProviders.map((provider) => ({
        providerId: provider.providerId,
        issuer: provider.issuer,
        domains: providerDomains(provider.domain),
      })),
      overdueInvoices: row._count.invoices,
    },
  };
}
