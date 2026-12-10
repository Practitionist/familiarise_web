/**
 * @jest-environment node
 */

/**
 * The page guard takes one surface or a page's own gate. Pricing & referrals
 * passes its gate, so the guard admits a viewer who is shown at least one tab
 * and sends anyone else to their landing page.
 */

const mockRole = { current: "ADMIN" };

jest.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`REDIRECT ${url}`);
  },
}));
jest.mock("next/headers", () => ({
  headers: async () => new Headers(),
}));
jest.mock("@/lib/auth-session-lookup", () => ({
  lookupSession: async () => ({
    kind: "found",
    session: { user: { id: "op-1", role: mockRole.current } },
  }),
}));
jest.mock("@/lib/auth/qa-accounts", () => ({
  needsOperatorTwoFactor: () => false,
}));
jest.mock("@/lib/observability/identity", () => ({
  setSentryIdentityFromSession: jest.fn(),
}));
jest.mock("@/lib/prisma", () => ({ __esModule: true, default: {} }));
jest.mock("@/lib/profiles/ensure-org-workspace-profile", () => ({
  ensureOrgWorkspaceProfile: jest.fn(),
}));
jest.mock("@/utils/onboarding-completion", () => ({
  canUseOnboardingGate: jest.fn(),
}));

import { requireBackofficePage } from "@/lib/auth-guard";
import type { BackofficeSurface } from "@/lib/auth/backoffice-permissions";
import { opensPricingReferrals } from "@/lib/backoffice/pricing-referral-tabs";

beforeEach(() => {
  mockRole.current = "ADMIN";
});

it.each([
  ["ADMIN", "admin"],
  ["STAFF", "staff"],
  ["ADMIN", "staff"],
])("admits %s to Pricing & referrals in the %s tree", async (role, tree) => {
  mockRole.current = role;
  const { cap } = await requireBackofficePage(opensPricingReferrals, tree);
  expect(cap).toMatchObject({ tree, role });
});

it("hands the gate what the viewer holds in that tree, so an admin in the staff tree is checked as staff", async () => {
  const asked: Partial<Record<BackofficeSurface, boolean>> = {};
  await requireBackofficePage((holds) => {
    for (const surface of [
      "payments.read",
      "discounts.manage",
      "trialPricing.manage",
      "referrals.manage",
    ] satisfies BackofficeSurface[]) {
      asked[surface] = holds(surface);
    }
    return true;
  }, "staff");
  expect(asked).toEqual({
    "payments.read": true,
    "discounts.manage": false,
    "trialPricing.manage": false,
    "referrals.manage": false,
  });
});

it("sends a viewer the gate refuses to their landing page", async () => {
  mockRole.current = "STAFF";
  await expect(requireBackofficePage(() => false, "staff")).rejects.toThrow(
    "REDIRECT /dashboard/staff/support",
  );
  // A gate on the admin-only tabs alone refuses staff the same way.
  await expect(
    requireBackofficePage(
      (holds) => holds("discounts.manage") || holds("trialPricing.manage"),
      "staff",
    ),
  ).rejects.toThrow("REDIRECT /dashboard/staff/support");
});

it("still gates a page on one named surface", async () => {
  mockRole.current = "STAFF";
  await expect(
    requireBackofficePage("payments.read", "staff"),
  ).resolves.toBeDefined();
  await expect(
    requireBackofficePage("discounts.manage", "staff"),
  ).rejects.toThrow("REDIRECT /dashboard/staff/support");
});
