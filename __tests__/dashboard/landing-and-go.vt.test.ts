import { describe, expect, it } from "vitest";
import {
  backofficeLandingHref,
  resolveDashboardLanding,
} from "@/lib/dashboard/landing";
import { goLibraryHref, resolveGoHref } from "@/lib/dashboard/go";
import {
  accountSettingsHref,
  supportRequestsHref,
} from "@/lib/dashboard/account-href";

// #1527 §6 — where /dashboard lands and how /dashboard/go resolves a viewer.
describe("resolveDashboardLanding", () => {
  it("routes the back office: admin to Home, staff to the Support inbox (Q12)", () => {
    expect(resolveDashboardLanding({ role: "ADMIN" })).toBe(
      "/dashboard/admin/home",
    );
    expect(backofficeLandingHref("STAFF")).toBe("/dashboard/staff/support");
  });

  it("sends ORG_OPERATOR to its default org only while an ACTIVE member", () => {
    const user = {
      role: "ORG_OPERATOR",
      orgWorkspaceProfileId: "ow-1",
      organizationMemberships: [{ organizationId: "o1", role: "OWNER" }],
    };
    expect(resolveDashboardLanding(user, { workspaceLandingOrgId: "o1" })).toBe(
      "/dashboard/organization/o1",
    );
    expect(
      resolveDashboardLanding(user, { workspaceLandingOrgId: "gone" }),
    ).toBe("/dashboard/org-workspace/ow-1/home");
  });

  // The home follows the personas, expert first, whatever the role value says.
  it.each([
    ["LEARNER", "cp-1", "ce-1", "/dashboard/consultant/cp-1/home"],
    ["CONSULTANT", "cp-1", "ce-1", "/dashboard/consultant/cp-1/home"],
    ["LEARNER", null, "ce-1", "/dashboard/consultee/ce-1/home"],
    ["CONSULTANT", null, "ce-1", "/dashboard/consultee/ce-1/home"],
    ["LEARNER", "cp-1", null, "/dashboard/consultant/cp-1/home"],
    ["LEARNER", null, null, "/form/onboarding"],
  ])(
    "role %s with expert %s and learner %s lands on %s",
    (role, expertProfileId, learnerProfileId, home) => {
      const user = { role, expertProfileId, learnerProfileId };
      expect(resolveDashboardLanding(user)).toBe(home);
      const tree = home.replace(/\/home$/, "");
      const personal = tree.startsWith("/dashboard/consult");
      expect(supportRequestsHref(user)).toBe(
        personal ? `${tree}/support` : null,
      );
      expect(accountSettingsHref(user)).toBe(
        personal ? `${tree}/settings/account` : null,
      );
      expect(resolveGoHref("auto", ["appointments"], user)).toBe(
        personal ? `${tree}/appointments` : "/dashboard",
      );
    },
  );

  it("sends role=null to onboarding", () => {
    expect(resolveDashboardLanding({ role: null })).toBe("/form/onboarding");
  });
});

describe("resolveGoHref", () => {
  it("keeps workspace help links in the operator's own workspace", () => {
    const viewer = {
      role: "ORG_OPERATOR",
      orgWorkspaceProfileId: "workspace-1",
    };
    expect(resolveGoHref("auto", ["support", "feedback"], viewer)).toBe(
      "/dashboard/org-workspace/workspace-1/support/feedback",
    );
    expect(resolveGoHref("auto", ["support", "reports"], viewer)).toBe(
      "/dashboard/org-workspace/workspace-1/support/reports",
    );
    expect(resolveGoHref("auto", ["appointments"], viewer)).toBe("/dashboard");
  });
  const dual = {
    role: "USER",
    expertProfileId: "cp-1",
    learnerProfileId: "ce-1",
    organizationIds: ["o1"],
  };

  it("expert / client facets use the viewer's own profile ids", () => {
    expect(resolveGoHref("expert", ["earnings"], dual)).toBe(
      "/dashboard/consultant/cp-1/earnings",
    );
    expect(resolveGoHref("client", ["payments"], dual)).toBe(
      "/dashboard/consultee/ce-1/payments",
    );
    expect(resolveGoHref("client", [], { role: "USER" })).toBe("/dashboard");
  });

  it("auto resolves an appointment by the viewer's side of it", () => {
    const path = ["appointments", "a1"];
    const side = (
      asConsultant: boolean,
      asConsultee: boolean,
      organizationId: string | null = "o2",
    ) => ({ asConsultant, asConsultee, organizationId });
    expect(resolveGoHref("auto", path, dual, side(false, true))).toBe(
      "/dashboard/consultee/ce-1/appointments/a1",
    );
    expect(resolveGoHref("auto", path, dual, side(true, false))).toBe(
      "/dashboard/consultant/cp-1/appointments/a1",
    );
    expect(resolveGoHref("auto", path, dual, side(true, false, null))).toBe(
      "/dashboard/consultant/cp-1/appointments/a1",
    );
  });

  it("auto opens a booking of the viewer's organisation there, whichever side they are on", () => {
    const side = (asConsultant: boolean, asConsultee: boolean) => ({
      asConsultant,
      asConsultee,
      organizationId: "o1",
    });
    for (const sides of [
      side(false, true),
      side(true, false),
      side(false, false),
    ]) {
      expect(resolveGoHref("auto", ["appointments", "a1"], dual, sides)).toBe(
        "/dashboard/organization/o1/appointments/a1",
      );
    }
    expect(
      resolveGoHref(
        "auto",
        ["appointments", "a1", "recordings"],
        { role: "LEARNER", organizationIds: ["o1"] },
        side(false, false),
      ),
    ).toBe("/dashboard/organization/o1/appointments/a1/recordings");
    // A page the organisation tree lacks opens the booking itself.
    expect(
      resolveGoHref(
        "auto",
        ["appointments", "a1", "rebook"],
        dual,
        side(false, true),
      ),
    ).toBe("/dashboard/organization/o1/appointments/a1");
  });

  it("auto falls back expert-first, respects one-sided surfaces, rejects unsafe paths", () => {
    expect(resolveGoHref("auto", ["appointments"], dual)).toBe(
      "/dashboard/consultant/cp-1/appointments",
    );
    expect(resolveGoHref("auto", ["payments"], { ...dual, role: "USER" })).toBe(
      "/dashboard/consultee/ce-1/payments",
    );
    // Sell, Products, Collaborations and the editors exist only on the expert side.
    const learnerFirst = { ...dual, role: "LEARNER" };
    for (const path of [
      ["sell", "sessions"],
      ["products"],
      ["collaborations"],
      ["offerings", "webinar", "new"],
    ]) {
      expect(resolveGoHref("auto", path, learnerFirst)).toBe(
        `/dashboard/consultant/cp-1/${path.join("/")}`,
      );
    }
    expect(resolveGoHref("auto", ["..", "admin"], dual)).toBe("/dashboard");
    expect(resolveGoHref("nope", [], dual)).toBe("/dashboard");
  });
});

describe("go/library", () => {
  it("prefers the learner Library, falls back to My library, else /dashboard", () => {
    expect(
      resolveGoHref("library", [], {
        role: "USER",
        expertProfileId: "cp-1",
        learnerProfileId: "ce-1",
      }),
    ).toBe("/dashboard/consultee/ce-1/library");
    expect(
      resolveGoHref("library", [], {
        role: "USER",
        expertProfileId: "cp-1",
      }),
    ).toBe("/dashboard/consultant/cp-1/library");
    expect(
      resolveGoHref("auto", ["library"], {
        role: "USER",
        expertProfileId: "cp-1",
      }),
    ).toBe("/dashboard/consultant/cp-1/library");
    expect(
      resolveGoHref("library", [], {
        role: "ORG_OPERATOR",
        orgWorkspaceProfileId: "ow-1",
        organizationIds: ["o1"],
      }),
    ).toBe("/dashboard");
    expect(
      resolveGoHref("library", ["x"], {
        role: "LEARNER",
        learnerProfileId: "ce-1",
      }),
    ).toBe("/dashboard");
  });

  it("builds the receipt link with the tab the go page forwards", () => {
    expect(goLibraryHref()).toBe("/dashboard/go/library");
    expect(goLibraryHref("purchases")).toBe(
      "/dashboard/go/library?tab=purchases",
    );
  });
});

// #1527 — the Help Center's signed-in "Open a support request" and the header
// Help menu land on the viewer's own Support requests page.
describe("support requests targets", () => {
  it("go/auto/support reaches either personal tree; staff have none", () => {
    expect(
      resolveGoHref("auto", ["support"], {
        role: "USER",
        expertProfileId: "cp-1",
      }),
    ).toBe("/dashboard/consultant/cp-1/support");
    expect(
      resolveGoHref("auto", ["support"], {
        role: "LEARNER",
        learnerProfileId: "ce-1",
      }),
    ).toBe("/dashboard/consultee/ce-1/support");
    expect(
      supportRequestsHref({ role: "LEARNER", learnerProfileId: "ce-1" }),
    ).toBe("/dashboard/consultee/ce-1/support");
    expect(supportRequestsHref({ role: "STAFF" })).toBeNull();
  });
});
