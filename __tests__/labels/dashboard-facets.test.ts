import { describe, expect, it } from "vitest";
import {
  resolveDashboardFacets,
  type DashboardFacetInput,
} from "@/lib/labels/personal-dashboard";

const base: DashboardFacetInput = {
  role: "LEARNER",
  memberships: [],
};

const keys = (input: DashboardFacetInput) => {
  const f = resolveDashboardFacets(input);
  return {
    you: f.you.map((x) => x.label),
    organizations: f.organizations.map((x) => x.label),
    platform: f.platform.map((x) => x.label),
    create: f.actions.createOrganizationHref,
    becomeExpert: f.actions.becomeExpertHref,
  };
};

// #1527 Q1 — the switcher's facet groups per identity mix.
describe("resolveDashboardFacets", () => {
  it("consultee only: Learner, can become an expert", () => {
    expect(
      keys({ ...base, learnerProfileId: "ce-1", canBecomeExpert: true }),
    ).toEqual({
      you: ["Learner"],
      organizations: [],
      platform: [],
      create: null,
      becomeExpert: "/form/onboarding?add=EXPERT",
    });
  });

  it("consultant only: Expert, nothing to add", () => {
    expect(keys({ ...base, role: "USER", expertProfileId: "cp-1" })).toEqual({
      you: ["Expert"],
      organizations: [],
      platform: [],
      create: null,
      becomeExpert: null,
    });
  });

  it("consultant who also booked: Expert and Learner", () => {
    const f = resolveDashboardFacets({
      ...base,
      role: "USER",
      expertProfileId: "cp-1",
      learnerProfileId: "ce-1",
    });
    // #1527 — end users read Expert / Learner, B2C as well as B2B.
    expect(f.you.map((x) => [x.label, x.sublabel, x.href])).toEqual([
      ["Expert", "Your practice", "/dashboard/consultant/cp-1/home"],
      ["Learner", "Your bookings & learning", "/dashboard/consultee/ce-1/home"],
    ]);
  });

  it("member of two orgs: bare org links, humanized roles, pending badge", () => {
    const f = resolveDashboardFacets({
      ...base,
      learnerProfileId: "ce-1",
      memberships: [
        {
          organizationId: "o1",
          organizationName: "Acme",
          role: "MEMBER",
          persona: "LEARNER",
          status: "ACTIVE",
          orgStatus: "ACTIVE",
        },
        {
          organizationId: "o2",
          organizationName: "Globex",
          role: "BILLING_ADMIN",
          status: "PENDING",
          orgStatus: "ACTIVE",
        },
      ],
    });
    expect(
      f.organizations.map((o) => [o.href, o.roleLabel, o.statusLabel]),
    ).toEqual([
      ["/dashboard/organization/o1", "Learner", null],
      ["/dashboard/organization/o2", "Billing admin", "Pending"],
    ]);
  });

  it("org status outranks membership status in the badge", () => {
    const f = resolveDashboardFacets({
      ...base,
      memberships: [
        {
          organizationId: "o3",
          organizationName: "Initech",
          role: "OWNER",
          status: "ACTIVE",
          orgStatus: "PENDING_VERIFICATION",
        },
      ],
    });
    expect(f.organizations[0].statusLabel).toBe("Pending verification");
  });

  it("ORG_OPERATOR: All organizations, create in the workspace", () => {
    expect(
      keys({
        ...base,
        role: "ORG_OPERATOR",
        orgWorkspaceProfileId: "ow-1",
        canBecomeExpert: true,
      }),
    ).toEqual({
      you: [],
      organizations: ["All organizations"],
      platform: [],
      create: "/dashboard/org-workspace/ow-1/create",
      becomeExpert: "/form/onboarding?add=EXPERT",
    });
  });

  it("ADMIN: Admin platform facet", () => {
    expect(keys({ ...base, role: "ADMIN" })).toMatchObject({
      platform: ["Admin"],
      becomeExpert: null,
    });
  });

  it("STAFF: Staff platform facet at their own tree", () => {
    const f = resolveDashboardFacets({
      ...base,
      role: "STAFF",
      staffProfileId: "sp-1",
    });
    expect(f.platform.map((x) => [x.label, x.href])).toEqual([
      ["Staff", "/dashboard/staff/support"],
    ]);
    expect(f.actions.becomeExpertHref).toBeNull();
  });
});
