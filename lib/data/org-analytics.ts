/**
 * Shared analytics aggregate read for an organization.
 *
 * Extracted from GET /api/organizations/[orgId]/analytics so the route and
 * the org home + analytics server pages' SSR prefetch read through one code
 * path — the SSR cache and the CSR fetch can't drift. Auth stays at the call
 * site: the route enforces requireOrgAccess; the prefetch runs under the
 * dashboard layout's gate.
 *
 * Returns a fully plain/JSON-safe object (no Date, no bigint — money fields
 * pass through sumPaise) so it crosses the RSC→client boundary and React Query
 * hydration applies verbatim.
 */

import type {
  FundingSource,
  OrgRole,
  OrgStatus,
  OverageChargeStatus,
} from "@prisma/client";
import prisma from "@/lib/prisma";
import { ledgerAccountId } from "@/lib/payments/ledger/post";
import {
  walletActivityByReason,
  walletLedgerLineSelect,
} from "@/lib/api/organizations/wallet";
import { memberPaidPaymentWhere } from "@/lib/data/org-sponsored-seats";
import { outstandingPaiseByInvoice } from "@/lib/payments/billing/invoice-balance";
import { sumPaise } from "@/lib/payments/utils/money";
import {
  istMonthKey,
  istMonthKeys,
  istMonthStart,
} from "@/lib/compliance/ist-period";
import {
  resolveActivationSignals,
  type OrgActivationSignals,
} from "@/lib/enterprise/org-activation-signals";
import { isHostOrgsEnabled } from "@/lib/enterprise/feature-flag";
import { hasOrgPermission, type OrgSurface } from "@/lib/auth/org-permissions";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";
import { realPaymentWhere } from "@/lib/payments/go-live";

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

/** A utilization's live overage: its batches' marginals, or its price when an over-cap row has no event. */
function liveOveragePaise(
  u: {
    wasOverage: boolean;
    overageEvents: {
      marginalPaise: number;
      chargeStatus: OverageChargeStatus;
      reversedAt: Date | null;
    }[];
  },
  pricePaise: number,
): number {
  if (u.overageEvents.length === 0) return u.wasOverage ? pricePaise : 0;
  return u.overageEvents
    .filter((e) => !e.reversedAt && e.chargeStatus !== "REVERSED")
    .reduce((sum, e) => sum + e.marginalPaise, 0);
}

export interface OrgMonthlySeriesPoint {
  month: string;
  spendPaise: number;
  engagementsCount: number;
  overagePaise: number;
  activeLearners: number;
}

export interface OrgProgramBreakdownRow {
  programId: string;
  name: string;
  subType: string;
  utilizedPaise: number;
  engagementsUsed: number;
  overageCount: number;
  overagePaise: number;
}

export interface OrgAnalyticsPayload {
  status: OrgStatus;
  capabilities: {
    canSponsor: boolean;
    canHost: boolean;
    fundingSource: FundingSource | null;
    walletBalancePaise: number | null;
    currency: string | null;
  };
  activation: OrgActivationSignals;
  members: {
    total: number;
    active: number;
    byRole: Array<{ role: OrgRole; count: number }>;
  };
  programs: {
    total: number;
    active: number;
    activeAssignments: number;
    /** Members holding at least one of those places; null without `programs.read`. */
    people: number | null;
  };
  monthlySeries: OrgMonthlySeriesPoint[];
  programBreakdown: OrgProgramBreakdownRow[];
  wallet: {
    balancePaise: number;
    /** The floor below which the wallet-low alert fires; null when unset. */
    minBalancePaise: number | null;
    recent: Array<{ reason: string; count: number; deltaPaise: number }>;
  } | null;
  invoices: {
    outstandingCount: number;
    outstandingPaise: number;
    pastDueCount: number;
    paidLast30dCount: number;
    paidLast30dPaise: number;
  } | null;
  subscription: {
    model: "PER_SEAT" | "FLAT_FEE";
    cycle: "MONTHLY" | "QUARTERLY" | "ANNUAL";
    flatFeePaise: number | null;
  } | null;
  reimbursements: {
    last30dCount: number;
    last30dPaise: number;
  } | null;
  earnings: Array<{
    status: string;
    count: number;
    orgSharePaise: number;
    refundedPaise: number;
  }> | null;
}

/** `null` when the org row doesn't exist (route maps this to a 404). */
export async function getOrgAnalytics(
  orgId: string,
): Promise<OrgAnalyticsPayload | null> {
  const org = await prisma.organization.findUnique({
    where: { id: orgId },
    select: {
      status: true,
      canSponsor: true,
      canHost: true,
      billingAccount: {
        select: {
          id: true,
          fundingSource: true,
          walletBalancePaise: true,
          minBalancePaise: true,
        },
      },
    },
  });
  if (!org) return null;

  const now = new Date();
  const thirtyDaysAgo = new Date(now.getTime() - THIRTY_DAYS_MS);
  const monthKeys = istMonthKeys(now, 6);
  const sixMonthsStart = istMonthStart(monthKeys[0]);

  // Same row as the include above: BillingAccount.ownerOrgId is a @unique
  // 1:1 back-reference to Organization.billingAccountId, so this is the
  // identical account — no separate round-trip needed. (Was a serial
  // findFirst that added one DB hop to every org home/analytics render.)
  const baId = org.billingAccount ? { id: org.billingAccount.id } : null;

  const [
    memberAggregate,
    memberByRole,
    programTotal,
    assignmentsByMember,
    recentWallet,
    unpaidInvoices,
    paidInvoiceReceipts,
    pastDueInvoiceCount,
    earningsAggregate,
    licenseSubscription,
    reimbursementAgg,
    activationSignals,
    sixMonthUtilizations,
    programsWithUsage,
  ] = await Promise.all([
    prisma.orgMembership.groupBy({
      by: ["status"],
      where: { organizationId: orgId },
      _count: { _all: true },
    }),
    prisma.orgMembership.groupBy({
      by: ["role"],
      where: { organizationId: orgId, status: "ACTIVE" },
      _count: { _all: true },
    }),
    prisma.program.groupBy({
      by: ["status"],
      where: { contract: { organizationId: orgId } },
      _count: { _all: true },
    }),
    prisma.programAssignment.groupBy({
      by: ["orgMembershipId"],
      _count: { _all: true },
      where: {
        program: { contract: { organizationId: orgId } },
        periodEnd: { gte: now },
      },
    }),
    // The org's WALLET journal lines of the last 30 days, grouped by the reason the
    // Wallet tab shows; the window is bounded, so folding them in app code is fine.
    org.billingAccount?.fundingSource === "WALLET" &&
    baId &&
    SETTLEMENT_CURRENCY
      ? (async (): Promise<
          Array<{ reason: string; count: number; deltaPaise: number | null }>
        > => {
          const entries = await prisma.ledgerEntry.findMany({
            where: {
              // #783 — INR-only ledger; WALLET is keyed INR by every posting.
              accountId: ledgerAccountId({
                kind: "WALLET",
                organizationId: orgId,
              }),
              createdAt: { gte: thirtyDaysAgo },
            },
            select: walletLedgerLineSelect,
          });
          return walletActivityByReason(entries);
        })()
      : Promise.resolve(
          [] as Array<{
            reason: string;
            count: number;
            deltaPaise: number | null;
          }>,
        ),
    org.billingAccount?.fundingSource === "INVOICE" && baId
      ? prisma.organizationInvoice.findMany({
          where: {
            billingAccountId: baId.id,
            status: { in: ["ISSUED", "OVERDUE"] },
          },
          select: { id: true, totalPaise: true },
        })
      : Promise.resolve([]),
    org.billingAccount?.fundingSource === "INVOICE" && baId
      ? prisma.organizationInvoiceReceipt.findMany({
          where: {
            invoice: {
              billingAccountId: baId.id,
              status: "PAID",
              paidAt: { gte: thirtyDaysAgo },
            },
          },
          select: { invoiceId: true, amountPaise: true, returnedPaise: true },
        })
      : Promise.resolve([]),
    org.billingAccount?.fundingSource === "INVOICE" && baId
      ? prisma.organizationInvoice.count({
          where: {
            billingAccountId: baId.id,
            status: "OVERDUE",
          },
        })
      : Promise.resolve(0),
    // Honesty gate (#687): with ENABLE_HOST_ORGS off no new splits accrue, so
    // don't surface host earnings even if canHost is still set on the row.
    isHostOrgsEnabled() && org.canHost
      ? prisma.organizationEarnings.groupBy({
          by: ["status"],
          where: { organizationId: orgId, payment: realPaymentWhere() },
          _sum: { orgSharePaise: true, refundedAmountPaise: true },
          _count: { _all: true },
        })
      : Promise.resolve([]),
    // BillingSubscription is set up by the LICENSE contract create flow
    // (see app/api/organizations/[orgId]/contracts/route.ts). For LICENSE
    // orgs we surface it so the home Get-Started checklist can mark
    // "Configure billing settings" done once a fee has been captured.
    org.billingAccount?.fundingSource === "LICENSE" && baId
      ? prisma.billingSubscription.findUnique({
          where: { billingAccountId: baId.id },
          select: { id: true, model: true, cycle: true, flatFeePaise: true },
        })
      : Promise.resolve(null),
    // PERSONAL-funded orgs: org-tagged SUCCEEDED payments in the last
    // 30d (members paid out of pocket). Drives the /home reimbursement
    // summary card — full report lives at /reimbursements. (#714)
    org.billingAccount?.fundingSource === "PERSONAL"
      ? prisma.payment.aggregate({
          where: {
            ...memberPaidPaymentWhere(orgId),
            createdAt: { gte: thirtyDaysAgo },
          },
          _sum: { amountPaise: true },
          _count: { _all: true },
        })
      : Promise.resolve(null),
    // #777 §A / #779 §F — the extra signals (contract / KYB / contract-expiring /
    // pending-overage / stuck-payout / credit cap-near) the home action-center
    // needs but the tiles above don't already carry.
    resolveActivationSignals(orgId),
    prisma.bookingUtilization.findMany({
      where: {
        reversedAt: null,
        deletedAt: null,
        createdAt: { gte: sixMonthsStart },
        programAssignment: {
          program: { contract: { organizationId: orgId } },
        },
      },
      select: {
        createdAt: true,
        engagementsConsumed: true,
        priceAtBookingPaise: true,
        wasOverage: true,
        overageEvents: {
          select: {
            marginalPaise: true,
            chargeStatus: true,
            reversedAt: true,
          },
        },
        programAssignment: {
          select: {
            orgMembershipId: true,
            programId: true,
          },
        },
      },
    }),
    prisma.program.findMany({
      relationLoadStrategy: "join",
      where: {
        contract: { organizationId: orgId },
        archivedAt: null,
      },
      select: {
        id: true,
        name: true,
        type: true,
        assignments: {
          select: {
            utilizations: {
              where: {
                reversedAt: null,
                deletedAt: null,
                createdAt: { gte: sixMonthsStart },
              },
              select: {
                priceAtBookingPaise: true,
                engagementsConsumed: true,
                wasOverage: true,
                overageEvents: {
                  select: {
                    marginalPaise: true,
                    chargeStatus: true,
                    reversedAt: true,
                  },
                },
              },
            },
          },
        },
      },
      orderBy: { createdAt: "desc" },
    }),
  ]);
  const owed = await outstandingPaiseByInvoice(prisma, unpaidInvoices);
  const outstandingPaise = [...owed.values()].reduce((a, b) => a + b, 0);

  const memberTotal = memberAggregate.reduce(
    (acc, s) => acc + s._count._all,
    0,
  );
  const memberActive =
    memberAggregate.find((s) => s.status === "ACTIVE")?._count._all ?? 0;

  const programActive =
    programTotal.find((p) => p.status === "ACTIVE")?._count._all ?? 0;
  const programTotalCount = programTotal.reduce(
    (acc, s) => acc + s._count._all,
    0,
  );

  const buckets = new Map<
    string,
    {
      spendPaise: number;
      engagementsCount: number;
      overagePaise: number;
      learners: Set<string>;
    }
  >();
  for (const key of monthKeys) {
    buckets.set(key, {
      spendPaise: 0,
      engagementsCount: 0,
      overagePaise: 0,
      learners: new Set<string>(),
    });
  }

  for (const u of sixMonthUtilizations) {
    const dt =
      u.createdAt instanceof Date ? u.createdAt : new Date(u.createdAt);
    const bucket = buckets.get(istMonthKey(dt));
    if (!bucket) continue;

    const pricePaise = Number(u.priceAtBookingPaise ?? 0);
    const engagements = Number(u.engagementsConsumed ?? 0);
    bucket.spendPaise += pricePaise;
    bucket.engagementsCount += engagements;

    bucket.overagePaise += liveOveragePaise(u, pricePaise);

    if (u.programAssignment?.orgMembershipId) {
      bucket.learners.add(u.programAssignment.orgMembershipId);
    }
  }

  // Money that came and stayed: credit, a refund or a lost dispute is none.
  const keptReceipts = paidInvoiceReceipts.filter(
    (r) => r.amountPaise > r.returnedPaise,
  );

  const monthlySeries: OrgMonthlySeriesPoint[] = monthKeys.map((month) => {
    const b = buckets.get(month)!;
    return {
      month,
      spendPaise: b.spendPaise,
      engagementsCount: b.engagementsCount,
      overagePaise: b.overagePaise,
      activeLearners: b.learners.size,
    };
  });

  const programBreakdown: OrgProgramBreakdownRow[] = programsWithUsage.map(
    (p) => {
      let utilizedPaise = 0;
      let engagementsUsed = 0;
      let overageCount = 0;
      let overagePaise = 0;

      for (const a of p.assignments ?? []) {
        for (const u of a.utilizations ?? []) {
          const pricePaise = Number(u.priceAtBookingPaise ?? 0);
          utilizedPaise += pricePaise;
          engagementsUsed += Number(u.engagementsConsumed ?? 0);
          if (u.wasOverage) {
            overageCount += 1;
          }
          overagePaise += liveOveragePaise(u, pricePaise);
        }
      }

      return {
        programId: p.id,
        name: p.name,
        subType: p.type,
        utilizedPaise,
        engagementsUsed,
        overageCount,
        overagePaise,
      };
    },
  );

  return {
    status: org.status,
    capabilities: {
      canSponsor: org.canSponsor,
      canHost: org.canHost,
      fundingSource: org.billingAccount?.fundingSource ?? null,
      walletBalancePaise: org.billingAccount?.walletBalancePaise ?? null,
      currency: SETTLEMENT_CURRENCY,
    },
    activation: activationSignals,
    members: {
      total: memberTotal,
      active: memberActive,
      byRole: memberByRole.map((r) => ({
        role: r.role,
        count: r._count._all,
      })),
    },
    programs: {
      total: programTotalCount,
      active: programActive,
      activeAssignments: assignmentsByMember.reduce(
        (acc, m) => acc + m._count._all,
        0,
      ),
      people: assignmentsByMember.length,
    },
    monthlySeries,
    programBreakdown,
    wallet:
      org.billingAccount?.fundingSource === "WALLET"
        ? {
            balancePaise: org.billingAccount.walletBalancePaise ?? 0,
            minBalancePaise: org.billingAccount.minBalancePaise,
            recent: recentWallet.map((r) => ({
              reason: r.reason,
              count: Number(r.count),
              deltaPaise: Number(r.deltaPaise ?? 0),
            })),
          }
        : null,
    invoices:
      org.billingAccount?.fundingSource === "INVOICE"
        ? {
            outstandingCount: unpaidInvoices.length,
            outstandingPaise,
            pastDueCount: pastDueInvoiceCount,
            paidLast30dCount: new Set(keptReceipts.map((r) => r.invoiceId))
              .size,
            paidLast30dPaise: keptReceipts.reduce(
              (sum, r) => sum + r.amountPaise - r.returnedPaise,
              0,
            ),
          }
        : null,
    subscription: licenseSubscription
      ? {
          model: licenseSubscription.model,
          cycle: licenseSubscription.cycle,
          flatFeePaise: licenseSubscription.flatFeePaise,
        }
      : null,
    reimbursements: reimbursementAgg
      ? {
          last30dCount: reimbursementAgg._count._all,
          last30dPaise: sumPaise(reimbursementAgg._sum.amountPaise),
        }
      : null,
    // Honesty gate (#687): mirror the query gate above — flag off ⇒ null, not
    // an empty array, so a still-canHost row doesn't imply zeroed host earnings.
    earnings:
      isHostOrgsEnabled() && org.canHost
        ? earningsAggregate.map((e) => ({
            status: e.status,
            count: e._count._all,
            orgSharePaise: sumPaise(e._sum.orgSharePaise),
            refundedPaise: sumPaise(e._sum.refundedAmountPaise),
          }))
        : null,
  };
}

/**
 * The Overview's signals, each sent only to a role holding the surface it is
 * read from, so the payload says no more than that surface would.
 */
function activationForRole(
  signals: OrgActivationSignals,
  role: OrgRole,
): OrgActivationSignals {
  const can = (surface: OrgSurface) => hasOrgPermission({ role }, surface);
  const only = <T>(surface: OrgSurface, value: T): T | null =>
    can(surface) ? value : null;
  const capped =
    signals.cappedProgram?.unit === "RUPEES" && !can("billing.read")
      ? null
      : signals.cappedProgram;
  return {
    ...signals,
    contractExpiringSoonCount: only(
      "contracts.read",
      signals.contractExpiringSoonCount,
    ),
    expiringContract: only("contracts.read", signals.expiringContract),
    buyerAddressComplete: only("settings.manage", signals.buyerAddressComplete),
    pendingOverageCount: only("programs.read", signals.pendingOverageCount),
    overageProgramId: only("programs.read", signals.overageProgramId ?? null),
    pendingOveragePaise: can("billing.read")
      ? only("programs.read", signals.pendingOveragePaise)
      : null,
    cappedProgram: only("programs.read", capped),
    stuckPayoutCount: only("payouts.read", signals.stuckPayoutCount),
    pendingInvitationCount: only(
      "invitations.manage",
      signals.pendingInvitationCount,
    ),
    unsentInvitationCount: only(
      "invitations.manage",
      signals.unsentInvitationCount,
    ),
    unscheduledPaidCount: only(
      "appointments.unscheduled.read",
      signals.unscheduledPaidCount,
    ),
    unscheduledOldestAt: only(
      "appointments.unscheduled.read",
      signals.unscheduledOldestAt,
    ),
  };
}

/**
 * #1527 — money in the analytics payload follows the matrix: without
 * `billing.read` (SUPPORT) every paise figure goes; without `payouts.read`
 * (MANAGER, decision 1) the host-earnings split goes. Applied before the
 * payload leaves the server (API response and SSR seeds alike).
 */
export function orgAnalyticsForRole(
  payload: OrgAnalyticsPayload,
  role: OrgRole,
): OrgAnalyticsPayload {
  const can = (surface: OrgSurface) => hasOrgPermission({ role }, surface);
  const shared: OrgAnalyticsPayload = {
    ...payload,
    activation: activationForRole(payload.activation, role),
    programs: can("programs.read")
      ? payload.programs
      : { ...payload.programs, people: null },
  };
  if (!can("billing.read")) {
    return {
      ...shared,
      capabilities: { ...payload.capabilities, walletBalancePaise: null },
      monthlySeries: (payload.monthlySeries ?? []).map((pt) => ({
        ...pt,
        spendPaise: 0,
        overagePaise: 0,
      })),
      programBreakdown: (payload.programBreakdown ?? []).map((row) => ({
        ...row,
        utilizedPaise: 0,
        overagePaise: 0,
      })),
      wallet: null,
      invoices: null,
      subscription: null,
      reimbursements: null,
      earnings: null,
    };
  }
  if (!can("payouts.read")) {
    return { ...shared, earnings: null };
  }
  return shared;
}
