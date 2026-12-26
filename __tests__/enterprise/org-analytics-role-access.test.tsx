/**
 * The Overview's signals reach a role only when it holds the surface they are
 * read from, from the analytics route and from the page's prefetch alike.
 */
import { NextRequest, NextResponse } from "next/server";
import type { OrgRole } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { viewer, payload } = vi.hoisted(() => ({
  viewer: { role: "OWNER" as string },
  payload: {
    status: "ACTIVE",
    capabilities: {
      canSponsor: true,
      canHost: true,
      fundingSource: "INVOICE",
      walletBalancePaise: null,
      currency: "INR",
    },
    activation: {
      hasContract: true,
      hasActiveContract: true,
      contractExpiringSoonCount: 1,
      expiringContract: { endsAt: "2027-01-28T00:00:00Z", programCount: 3 },
      buyerAddressComplete: true,
      pendingOverageCount: 3,
      pendingOveragePaise: 945_000,
      overageProgramId: "p-1",
      stuckPayoutCount: 2,
      cappedProgram: {
        name: "Coaching",
        unit: "RUPEES",
        used: 90,
        total: 100,
        percent: 90,
        periodEnd: "2027-01-31T00:00:00Z",
      },
      suspendedMemberUpcomingCount: 1,
      pendingInvitationCount: 8,
      unsentInvitationCount: 2,
      unscheduledPaidCount: 3,
      unscheduledOldestAt: "2027-01-08T00:00:00Z",
    },
    members: { total: 9, active: 9, byRole: [] },
    programs: { total: 3, active: 3, activeAssignments: 8, people: 5 },
    monthlySeries: [],
    programBreakdown: [],
    wallet: null,
    invoices: { outstandingCount: 1, pastDueCount: 1 },
    subscription: null,
    reimbursements: null,
    earnings: [],
  },
}));

vi.mock("@/lib/auth-helpers", async () => {
  const { hasOrgPermission } = await import("@/lib/auth/org-permissions");
  return {
    requireOrgAccess: async (
      _orgId: string,
      options: { permission?: Parameters<typeof hasOrgPermission>[1] },
    ) => {
      const member = { role: viewer.role as OrgRole, status: "ACTIVE" };
      if (options.permission && !hasOrgPermission(member, options.permission)) {
        return { error: NextResponse.json({}, { status: 403 }) };
      }
      return {
        member,
        org: { canSponsor: true, canHost: true },
        session: { user: { id: "u1", timezone: "Asia/Kolkata" } },
      };
    },
  };
});
vi.mock("@/lib/data/org-analytics", async (original) => ({
  ...(await original<typeof import("@/lib/data/org-analytics")>()),
  getOrgAnalytics: async () => structuredClone(payload),
}));
vi.mock("@/lib/data/org-activity", () => ({
  getOrgActivityFeed: async () => [],
}));
vi.mock("@/lib/data/org-overview", () => ({
  getOrgMemberOverview: async () => null,
}));
vi.mock("@/app/dashboard/organization/[orgId]/home/HomePageClient", () => ({
  HomePageClient: () => null,
}));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));

import { GET } from "@/app/api/organizations/[orgId]/analytics/route";
import OrgHomePage from "@/app/dashboard/organization/[orgId]/home/page";
import { hasOrgPermission, type OrgSurface } from "@/lib/auth/org-permissions";
import type { OrgAnalyticsPayload } from "@/lib/data/org-analytics";

const ROLES: OrgRole[] = [
  "OWNER",
  "MAINTAINER",
  "BILLING_ADMIN",
  "MANAGER",
  "SUPPORT",
  "MEMBER",
];
const params = Promise.resolve({ orgId: "org_1" });

/** Each signal and the surface that reads it. */
const SURFACE_OF: [keyof OrgAnalyticsPayload["activation"], OrgSurface][] = [
  ["contractExpiringSoonCount", "contracts.read"],
  ["expiringContract", "contracts.read"],
  ["buyerAddressComplete", "settings.manage"],
  ["pendingOverageCount", "programs.read"],
  ["pendingOveragePaise", "billing.read"],
  ["overageProgramId", "programs.read"],
  ["cappedProgram", "billing.read"],
  ["stuckPayoutCount", "payouts.read"],
  ["pendingInvitationCount", "invitations.manage"],
  ["unsentInvitationCount", "invitations.manage"],
  ["unscheduledPaidCount", "appointments.unscheduled.read"],
  ["unscheduledOldestAt", "appointments.unscheduled.read"],
];

function expectScoped(data: OrgAnalyticsPayload, role: OrgRole) {
  for (const [field, surface] of SURFACE_OF) {
    const held = hasOrgPermission({ role }, surface);
    expect([field, data.activation[field]]).toEqual([
      field,
      held ? payload.activation[field] : null,
    ]);
  }
  expect(data.programs.people).toBe(
    hasOrgPermission({ role }, "programs.read") ? 5 : null,
  );
  expect(data.invoices).toEqual(
    hasOrgPermission({ role }, "billing.read") ? payload.invoices : null,
  );
}

beforeEach(() => {
  viewer.role = "OWNER";
});

describe("the analytics route", () => {
  it.each(ROLES)("%s", async (role) => {
    viewer.role = role;
    const res = await GET(new NextRequest("http://localhost/x"), { params });
    if (!hasOrgPermission({ role }, "operations.read")) {
      expect(res.status).toBe(403);
      return;
    }
    expectScoped(await res.json(), role);
  });
});

describe("the Overview page's prefetch", () => {
  it.each(ROLES)("%s", async (role) => {
    viewer.role = role;
    const element = await OrgHomePage({ params });
    const state = element.props.state as {
      queries: { queryKey: string[]; state: { data: OrgAnalyticsPayload } }[];
    };
    const seeded = state.queries.find((q) => q.queryKey[0] === "org-analytics");
    if (!hasOrgPermission({ role }, "activity.read")) {
      expect(seeded).toBeUndefined();
      return;
    }
    expectScoped(seeded!.state.data, role);
  });
});
