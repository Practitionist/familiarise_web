/**
 * Shared data reads for the operator (cross-org) workspace dashboard.
 *
 * Extracted from the org-workspace API routes so the routes and the
 * server pages' SSR prefetch read through one code path — the dehydrated
 * SSR cache and the client's CSR fetch can't drift. Auth stays at the
 * call site: each route keeps its own `requireApiAuth` + IDOR guard, and
 * the server pages run under the org-workspace layout's IDOR gate. These
 * functions take the already-authenticated `userId` (plus ids/cursor)
 * and return the EXACT object the corresponding route serialises as JSON.
 *
 * Return shapes are fully plain/JSON-safe (Dates pre-stringified to ISO)
 * so they cross the RSC→client boundary and React Query hydration applies
 * verbatim against the client query keys.
 */

import { reportSentryError } from "@/lib/observability/report";
import type {
  FundingSource,
  OrgRole,
  OrgAuditCategory,
  OrgStatus,
  Prisma,
} from "@prisma/client";
import prisma from "@/lib/prisma";
import { outstandingPaiseByInvoice } from "@/lib/payments/billing/org-invoice-settlement";
import { describeAuditRows } from "@/lib/enterprise/audit-describe";
import { isId } from "@/schemas/common/id";
import {
  SETTLEMENT_CURRENCY,
  withSettlementCurrency,
  type SettlementCurrency,
} from "@/lib/payments/settlement-currency";

/* ------------------------------------------------------------------ *
 * GET /api/organizations                                              *
 * ------------------------------------------------------------------ */

export interface OperatorOrgRow {
  orgMembershipId: string;
  role: OrgRole;
  status: string;
  organization: {
    id: string;
    name: string;
    slug: string;
    status: OrgStatus;
    canSponsor: boolean;
    canHost: boolean;
    logo: string | null;
    billingAccount: {
      fundingSource: FundingSource;
      walletBalancePaise: number | null;
      minBalancePaise: number | null;
      currency: SettlementCurrency;
    } | null;
  };
}

/**
 * The org list behind the workspace "your organizations" grid. Mirrors
 * the body of GET /api/organizations verbatim: `{ data: [...] }`.
 */
export async function getOperatorOrganizations(
  userId: string,
): Promise<{ data: OperatorOrgRow[] }> {
  const memberships = await prisma.orgMembership.findMany({
    relationLoadStrategy: "join",
    where: { userId, status: "ACTIVE" },
    include: {
      organization: {
        select: {
          id: true,
          name: true,
          slug: true,
          status: true,
          canSponsor: true,
          canHost: true,
          brandingProfile: { select: { logo: true } },
          billingAccount: {
            select: {
              fundingSource: true,
              walletBalancePaise: true,
              minBalancePaise: true,
            },
          },
        },
      },
    },
    orderBy: { createdAt: "asc" },
  });

  return {
    data: memberships.map((m) => ({
      orgMembershipId: m.id,
      role: m.role,
      status: m.status,
      organization: {
        id: m.organization.id,
        name: m.organization.name,
        slug: m.organization.slug,
        status: m.organization.status,
        canSponsor: m.organization.canSponsor,
        canHost: m.organization.canHost,
        // Flatten brandingProfile.logo so the UI sees the same shape as before.
        logo: m.organization.brandingProfile?.logo ?? null,
        billingAccount:
          m.organization.billingAccount &&
          withSettlementCurrency(m.organization.billingAccount),
      },
    })),
  };
}

/* ------------------------------------------------------------------ *
 * GET /api/org-workspace/[id]/billing                                 *
 * ------------------------------------------------------------------ */

export interface CurrencyTotal {
  currency: string;
  paise: number;
}

/** Headline totals over the ACTIVE organisations the caller owns. */
export interface WorkspaceBillingSummary {
  activeOrgs: number;
  /** Owned organisations in any other status; listed per org, never totalled. */
  inactiveOrgs: number;
  totalActiveMembers: number;
  /** One entry per currency (#1527) — never summed across currencies. */
  outstandingByCurrency: CurrencyTotal[];
  walletByCurrency: CurrencyTotal[];
}

export interface WorkspaceBillingPerOrgRow {
  organizationId: string;
  organizationName: string;
  organizationSlug: string;
  organizationStatus: string;
  fundingSource: FundingSource | null;
  currency: string;
  walletBalancePaise: number;
  outstandingCount: number;
  outstandingPaise: number;
  /** Of those unpaid, how many are past their due date. */
  overdueCount: number;
  activeMembers: number;
}

export interface WorkspaceBillingRollup {
  summary: WorkspaceBillingSummary;
  perOrg: WorkspaceBillingPerOrgRow[];
}

/**
 * Cross-org billing roll-up over every org the caller OWNS. Shared by
 * the workspace home stats row (`.summary`) and the billing page
 * (`.summary` + `.perOrg`). Mirrors GET /api/org-workspace/[id]/billing.
 */
export async function getWorkspaceBillingRollup(
  userId: string,
): Promise<WorkspaceBillingRollup> {
  const ownedMemberships = await prisma.orgMembership.findMany({
    where: { userId, role: "OWNER", status: "ACTIVE" },
    select: {
      organizationId: true,
      organization: {
        select: {
          id: true,
          name: true,
          slug: true,
          status: true,
          billingAccount: {
            select: {
              id: true,
              walletBalancePaise: true,
              fundingSource: true,
            },
          },
        },
      },
    },
  });

  const orgIds = ownedMemberships.map((m) => m.organizationId);

  if (orgIds.length === 0) {
    return {
      summary: {
        activeOrgs: 0,
        inactiveOrgs: 0,
        totalActiveMembers: 0,
        outstandingByCurrency: [],
        walletByCurrency: [],
      },
      perOrg: [],
    };
  }

  const [invoices, memberAgg] = await Promise.all([
    prisma.organizationInvoice.findMany({
      where: {
        billingAccount: { ownerOrgId: { in: orgIds } },
        status: { in: ["ISSUED", "OVERDUE"] },
      },
      select: {
        id: true,
        billingAccountId: true,
        status: true,
        totalPaise: true,
      },
    }),
    prisma.orgMembership.groupBy({
      by: ["organizationId"],
      where: { organizationId: { in: orgIds }, status: "ACTIVE" },
      _count: { _all: true },
    }),
  ]);

  const invoiceByBA = new Map<
    string,
    { outstandingCount: number; outstandingPaise: number; overdueCount: number }
  >();
  // Less credit notes and part payments, as each organisation's Billing shows it.
  const owed = await outstandingPaiseByInvoice(prisma, invoices);
  for (const row of invoices) {
    const sum = invoiceByBA.get(row.billingAccountId) ?? {
      outstandingCount: 0,
      outstandingPaise: 0,
      overdueCount: 0,
    };
    sum.outstandingCount += 1;
    sum.outstandingPaise += owed.get(row.id) ?? 0;
    if (row.status === "OVERDUE") sum.overdueCount += 1;
    invoiceByBA.set(row.billingAccountId, sum);
  }
  const membersByOrg = new Map(
    memberAgg.map((row) => [row.organizationId, row._count._all]),
  );

  const rows = ownedMemberships.map((m) => {
    const ba = m.organization.billingAccount;
    const inv = ba ? invoiceByBA.get(ba.id) : undefined;
    return {
      organizationId: m.organization.id,
      organizationName: m.organization.name,
      organizationSlug: m.organization.slug,
      organizationStatus: m.organization.status,
      fundingSource: ba?.fundingSource ?? null,
      currency: SETTLEMENT_CURRENCY,
      walletBalancePaise: ba?.walletBalancePaise ?? 0,
      outstandingCount: inv?.outstandingCount ?? 0,
      outstandingPaise: inv?.outstandingPaise ?? 0,
      overdueCount: inv?.overdueCount ?? 0,
      activeMembers: membersByOrg.get(m.organization.id) ?? 0,
    };
  });

  // The headline totals count ACTIVE orgs only; the rest follow them in the per-org list.
  const active = rows.filter((o) => o.organizationStatus === "ACTIVE");
  const perOrg = [
    ...active,
    ...rows.filter((o) => o.organizationStatus !== "ACTIVE"),
  ];
  // #1527 — one total per currency: a USD org's paise are not rupees.
  const summary = {
    activeOrgs: active.length,
    inactiveOrgs: rows.length - active.length,
    totalActiveMembers: active.reduce((sum, o) => sum + o.activeMembers, 0),
    outstandingByCurrency: totalsByCurrency(active, (o) => o.outstandingPaise),
    walletByCurrency: totalsByCurrency(active, (o) => o.walletBalancePaise),
  };

  return { summary, perOrg };
}

/** Sum per currency, largest first; zero totals are dropped unless every one is zero. */
function totalsByCurrency<T extends { currency: string }>(
  rows: T[],
  pick: (row: T) => number,
): CurrencyTotal[] {
  const byCurrency = new Map<string, number>();
  for (const row of rows) {
    byCurrency.set(
      row.currency,
      (byCurrency.get(row.currency) ?? 0) + pick(row),
    );
  }
  const totals = [...byCurrency.entries()].map(([currency, paise]) => ({
    currency,
    paise,
  }));
  const nonZero = totals.filter((t) => t.paise !== 0);
  // All zero: one zero per billing currency, so the headline still names it.
  return (nonZero.length > 0 ? nonZero : totals).sort(
    (a, b) => b.paise - a.paise,
  );
}

/* ------------------------------------------------------------------ *
 * GET /api/org-workspace/[id]/activity                                *
 * ------------------------------------------------------------------ */

export const WORKSPACE_ACTIVITY_DEFAULT_LIMIT = 50;

export interface WorkspaceActivityRow {
  id: string;
  organizationId: string;
  organizationName: string | null;
  organizationSlug: string | null;
  category: string;
  action: string;
  description: string;
  createdAt: string;
  actorName: string | null;
}

export interface WorkspaceActivityOrgOption {
  id: string;
  name: string;
}

export interface WorkspaceActivityFilters {
  organizationId?: string | null;
  category?: OrgAuditCategory | null;
}

export interface WorkspaceActivityPage {
  data: WorkspaceActivityRow[];
  organizations: WorkspaceActivityOrgOption[];
  pagination: {
    hasMore: boolean;
    nextCursor: string | null;
    limit: number;
  };
}

/**
 * One page of the cross-org audit feed (latest-first, cursor on id).
 * Mirrors GET /api/org-workspace/[id]/activity. `createdAt` is
 * pre-stringified to ISO so the hydrated cache matches the client's
 * `ActivityResponse` (which types it as a string). Descriptions are in
 * words, with dates in `zone`.
 */
export async function getWorkspaceActivity(
  userId: string,
  zone: string,
  cursor: string | null,
  limit: number = WORKSPACE_ACTIVITY_DEFAULT_LIMIT,
  filters?: WorkspaceActivityFilters,
): Promise<WorkspaceActivityPage> {
  // A DEACTIVATED org's own routes refuse its OWNER, so its feed does too.
  const ownedOrgs = await prisma.orgMembership.findMany({
    where: {
      userId,
      role: "OWNER",
      status: "ACTIVE",
      organization: { status: { not: "DEACTIVATED" } },
    },
    select: {
      organizationId: true,
      organization: { select: { id: true, name: true, slug: true } },
    },
  });
  const organizations = ownedOrgs
    .map((o) => ({ id: o.organization.id, name: o.organization.name }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const orgIds = ownedOrgs.map((o) => o.organizationId);
  const orgById = new Map(
    ownedOrgs.map((o) => [o.organizationId, o.organization]),
  );

  if (orgIds.length === 0) {
    return {
      data: [],
      organizations: [],
      pagination: { hasMore: false, nextCursor: null, limit },
    };
  }

  const requestedOrgId = filters?.organizationId ?? null;
  const scopedOrgIds = requestedOrgId
    ? orgIds.filter((id) => id === requestedOrgId)
    : orgIds;
  if (scopedOrgIds.length === 0) {
    return {
      data: [],
      organizations,
      pagination: { hasMore: false, nextCursor: null, limit },
    };
  }

  const where: Prisma.OrgAuditLogWhereInput = {
    organizationId: { in: scopedOrgIds },
    ...(filters?.category ? { category: filters.category } : {}),
  };

  const rows = await prisma.orgAuditLog.findMany({
    where,
    orderBy: { createdAt: "desc" },
    take: limit + 1,
    ...(cursor && { cursor: { id: cursor }, skip: 1 }),
    select: {
      id: true,
      organizationId: true,
      actorOrgMembershipId: true,
      targetOrgMembershipId: true,
      category: true,
      action: true,
      description: true,
      details: true,
      createdAt: true,
    },
  });

  const hasMore = rows.length > limit;
  const slice = hasMore ? rows.slice(0, limit) : rows;
  const nextCursor = hasMore ? (slice[slice.length - 1]?.id ?? null) : null;

  const actorIds = Array.from(
    new Set(
      slice
        .map((r) => r.actorOrgMembershipId)
        // A platform admin's stub id is a label, not a membership.
        .filter((v): v is string => !!v && isId(v)),
    ),
  );
  const actors = actorIds.length
    ? await prisma.orgMembership.findMany({
        where: { id: { in: actorIds } },
        select: {
          id: true,
          user: { select: { name: true, email: true } },
        },
      })
    : [];
  const actorById = new Map(actors.map((a) => [a.id, a]));
  const descriptions = await describeAuditRows(slice, zone);

  const data = slice.map((r, i) => {
    const org = orgById.get(r.organizationId);
    const actor = r.actorOrgMembershipId
      ? actorById.get(r.actorOrgMembershipId)
      : undefined;
    return {
      id: r.id,
      organizationId: r.organizationId,
      organizationName: org?.name ?? null,
      organizationSlug: org?.slug ?? null,
      category: r.category,
      action: r.action,
      description: descriptions[i] ?? r.description,
      createdAt: r.createdAt.toISOString(),
      actorName: actor?.user?.name ?? actor?.user?.email ?? null,
    };
  });

  return {
    data,
    organizations,
    pagination: { hasMore, nextCursor, limit },
  };
}

/* ------------------------------------------------------------------ *
 * GET /api/org-workspace/[id]/settings                                *
 * ------------------------------------------------------------------ */

export interface WorkspaceSettingsProfile {
  id: string;
  defaultLandingOrganizationId: string | null;
  locale: string | null;
  updatedAt: string;
}

export interface WorkspaceSettingsCandidateOrg {
  id: string;
  name: string;
  status: string;
}

export interface WorkspaceSettings {
  profile: WorkspaceSettingsProfile;
  candidateOrgs: WorkspaceSettingsCandidateOrg[];
}

/**
 * Operator-level preferences + the owned-org picklist for the default
 * landing selector. Mirrors GET /api/org-workspace/[id]/settings.
 * `updatedAt` is pre-stringified to ISO so the hydrated cache matches
 * the client's `SettingsGetResponse` (which types it as a string).
 *
 * Throws when the profile row is absent — the route's IDOR guard has
 * already matched `orgWorkspaceProfileId` to `orgWorkspaceId`, so a
 * missing row is a genuine error and the SSR prefetch should reject
 * (Promise.allSettled degrades it to a client-side fetch).
 */
export async function getWorkspaceSettings(
  userId: string,
  orgWorkspaceId: string,
): Promise<WorkspaceSettings> {
  const profile = await prisma.orgWorkspaceProfile.findUnique({
    where: { id: orgWorkspaceId },
    select: {
      id: true,
      defaultLandingOrganizationId: true,
      locale: true,
      updatedAt: true,
    },
  });

  if (!profile) {
    // Modelled: the caller's Promise.allSettled degrades this to a
    // client-side fetch (see docstring above) — captured for visibility
    // into how often the IDOR-checked id resolves to no row.
    const notFoundErr = new Error("OrgWorkspaceProfile not found");
    reportSentryError(notFoundErr, {
      subsystem: "organizations",
      expected: true,
    });
    throw notFoundErr;
  }

  const ownedOrgs = await prisma.orgMembership.findMany({
    where: { userId, role: "OWNER", status: "ACTIVE" },
    select: {
      organization: { select: { id: true, name: true, status: true } },
    },
    orderBy: { createdAt: "desc" },
  });

  const candidateOrgs = ownedOrgs
    .map((m) => m.organization)
    .filter((o) => o.status !== "DEACTIVATED");

  return {
    profile: {
      id: profile.id,
      defaultLandingOrganizationId: profile.defaultLandingOrganizationId,
      locale: profile.locale,
      updatedAt: profile.updatedAt.toISOString(),
    },
    candidateOrgs,
  };
}
