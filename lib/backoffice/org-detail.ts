import { ORG_OWNER_WHERE } from "@/lib/backoffice/org-list";
import { OVERDUE_ORG_INVOICE_WHERE } from "@/lib/backoffice/queue-predicates";
import { toPlain } from "@/lib/data/serialize";
import { readOpenLicence } from "@/lib/enterprise/licence-closing";
import { readUnusedCreditPaise } from "@/lib/payments/billing/invoice-balance";
import { disputeDebtPaise } from "@/lib/payments/ledger/wallet-debt";
import { withSettlementCurrency } from "@/lib/payments/settlement-currency";
import { isWalletFrozen } from "@/lib/payments/wallet-freeze";
import prisma from "@/lib/prisma";
import { providerDomains } from "@/lib/sso/domains";

/**
 * The organisation page's header and Overview: identity, owner, KYB and GST
 * facts, the billing account with its wallet balance and freeze, the counts
 * behind the tab labels, and the SSO providers. The list tabs are read on
 * selection (lib/backoffice/org-sections.ts).
 */
export async function readOrgDetail(orgId: string) {
  const found = await prisma.organization.findUnique({
    relationLoadStrategy: "join",
    where: { id: orgId },
    select: {
      id: true,
      name: true,
      slug: true,
      status: true,
      canSponsor: true,
      canHost: true,
      requiresPO: true,
      paymentTermsDays: true,
      billingEmail: true,
      verificationReason: true,
      verificationSubmittedAt: true,
      verificationRejectedAt: true,
      createdAt: true,
      taxInfo: {
        select: {
          legalName: true,
          gstin: true,
          gstStateCode: true,
          gstRegStatus: true,
          panLast4: true,
        },
      },
      kybVerification: { select: { kybVerifiedAt: true } },
      billingAccount: {
        select: {
          id: true,
          creditLimitPaise: true,
          fundingSource: true,
          walletBalancePaise: true,
          subscription: {
            select: {
              contractId: true,
              model: true,
              cycle: true,
              flatFeePaise: true,
              ratePerSeatPaise: true,
              contract: { select: { status: true, effectiveTo: true } },
            },
          },
        },
      },
      // What the licence form can put on a contract.
      purchaseOrders: {
        where: { status: "ACTIVE" },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        select: { id: true, poNumber: true },
      },
      ssoSettings: { select: { enforceSSO: true } },
      // The longest-standing active owner, as the list names it.
      orgMemberships: {
        where: ORG_OWNER_WHERE,
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        take: 1,
        select: {
          user: { select: { id: true, name: true, email: true, role: true } },
        },
      },
      _count: {
        select: {
          orgMemberships: true,
          contracts: true,
          invoices: { where: OVERDUE_ORG_INVOICE_WHERE },
        },
      },
    },
  });
  if (!found) return null;
  const { orgMemberships, _count, ...org } = found;
  const walletFrozen = org.billingAccount
    ? await isWalletFrozen(prisma, org.billingAccount.id)
    : false;
  const walletDebtPaise = org.billingAccount
    ? await disputeDebtPaise(prisma, orgId)
    : 0;
  // What staff need to approve a provider: whether the org still holds a
  // verified DNS claim for every domain it covers (the approval route re-checks).
  const providers = await prisma.ssoProvider.findMany({
    where: { organizationId: orgId },
    select: {
      providerId: true,
      issuer: true,
      domain: true,
      domainVerified: true,
    },
    orderBy: { providerId: "asc" },
  });
  const verifiedDomains = new Set(
    (
      await prisma.orgDomainClaim.findMany({
        where: { organizationId: orgId, verifiedAt: { not: null } },
        select: { domain: true },
      })
    ).map((c) => c.domain),
  );
  const ssoProviders = providers.map((p) => ({
    ...p,
    claimVerified: providerDomains(p.domain).every((d) =>
      verifiedDomains.has(d),
    ),
  }));
  // toPlain: the page hands this to client components.
  return toPlain({
    ...org,
    // The account stores no currency; the wallet balance goes out naming it.
    billingAccount:
      org.billingAccount && withSettlementCurrency(org.billingAccount),
    owner: orgMemberships.at(0)?.user ?? null,
    counts: {
      members: _count.orgMemberships,
      contracts: _count.contracts,
      overdueInvoices: _count.invoices,
    },
    walletFrozen,
    // What a lost dispute on a top-up left it owing; new bookings wait for it.
    walletDebtPaise,
    // Credit earlier invoices left; their next invoice uses it by itself.
    unusedCreditPaise: await readUnusedCreditPaise(prisma, orgId),
    ssoProviders,
    // All a suspended organisation can be invoiced for.
    openLicence:
      org.status === "SUSPENDED"
        ? await readOpenLicence(prisma, orgId, new Date())
        : [],
  });
}

export type OrgDetail = NonNullable<Awaited<ReturnType<typeof readOrgDetail>>>;
