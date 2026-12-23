/**
 * @vitest-environment node
 */

/**
 * System health shows each tab to the roles its own reads admit: the three
 * job tabs to a viewer who manages jobs, Incidents to a viewer who reads
 * incidents. The page guard admits anyone shown at least one tab.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const mockRole = vi.hoisted(() => ({ current: "ADMIN" }));

vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`REDIRECT ${url}`);
  },
}));
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
}));
vi.mock("@/lib/auth-session-lookup", () => ({
  lookupSession: async () => ({
    kind: "found",
    session: { user: { id: "op-1", role: mockRole.current } },
  }),
}));
vi.mock("@/lib/auth/qa-accounts", () => ({
  needsOperatorTwoFactor: () => false,
}));
vi.mock("@/lib/observability/identity", () => ({
  setSentryIdentityFromSession: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({ __esModule: true, default: {} }));
vi.mock("@/lib/profiles/ensure-org-workspace-profile", () => ({
  ensureOrgWorkspaceProfile: vi.fn(),
}));
vi.mock("@/utils/onboarding-completion", () => ({
  canUseOnboardingGate: vi.fn(),
}));

import type { PlatformRole } from "@prisma/client";

import { requireBackofficePage } from "@/lib/auth-guard";
import {
  hasBackofficePermission,
  type BackofficeSurface,
} from "@/lib/auth/backoffice-permissions";
import {
  opensSystemHealth,
  showsJobTab,
  systemHealthTabs,
} from "@/lib/backoffice/system-health-tabs";

const holdsAs = (role: PlatformRole) => (surface: BackofficeSurface) =>
  hasBackofficePermission(role, surface);

beforeEach(() => {
  mockRole.current = "ADMIN";
});

describe("the tabs a role is shown", () => {
  it("shows an admin all four, in page order, opening on Problems", () => {
    const tabs = systemHealthTabs(holdsAs("ADMIN"));
    expect(tabs).toEqual(["problems", "backlog", "incidents", "jobs"]);
    expect(showsJobTab(tabs)).toBe(true);
    expect(opensSystemHealth(holdsAs("ADMIN"))).toBe(true);
  });

  it("shows staff Incidents alone, with no job tab to read for", () => {
    const tabs = systemHealthTabs(holdsAs("STAFF"));
    expect(tabs).toEqual(["incidents"]);
    expect(showsJobTab(tabs)).toBe(false);
    expect(opensSystemHealth(holdsAs("STAFF"))).toBe(true);
  });

  it.each(["USER", "ORG_OPERATOR"] as const)(
    "shows %s no tab and does not open the page",
    (role) => {
      expect(systemHealthTabs(holdsAs(role))).toEqual([]);
      expect(opensSystemHealth(holdsAs(role))).toBe(false);
    },
  );

  it("gates the job tabs on systemJobs.manage and Incidents on incidents.read, each on its own", () => {
    const only = (held: BackofficeSurface) => (surface: BackofficeSurface) =>
      surface === held;
    expect(systemHealthTabs(only("systemJobs.manage"))).toEqual([
      "problems",
      "backlog",
      "jobs",
    ]);
    expect(systemHealthTabs(only("incidents.read"))).toEqual(["incidents"]);
    // Declaring an incident is an action on the tab, not a way onto the page.
    expect(systemHealthTabs(only("incidents.declare"))).toEqual([]);
  });
});

describe("the page guard with the page's gate", () => {
  it.each([
    ["ADMIN", "admin"],
    ["STAFF", "staff"],
    ["ADMIN", "staff"],
  ])("admits %s in the %s tree", async (role, tree) => {
    mockRole.current = role;
    const { cap } = await requireBackofficePage(opensSystemHealth, tree);
    expect(cap).toMatchObject({ tree, role });
  });

  it("still keeps staff out of the admin tree", async () => {
    mockRole.current = "STAFF";
    await expect(
      requireBackofficePage(opensSystemHealth, "admin"),
    ).rejects.toThrow("REDIRECT /dashboard");
  });
});
