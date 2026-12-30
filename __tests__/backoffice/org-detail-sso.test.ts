/**
 * @vitest-environment node
 */

/** D22 — the org detail carries each SSO provider's approval inputs. */

import { expect, it, vi } from "vitest";
const mockPrisma = vi.hoisted(() => ({
  organization: { findUnique: vi.fn() },
  ssoProvider: { findMany: vi.fn() },
  orgDomainClaim: { findMany: vi.fn() },
  creditNote: { findMany: vi.fn(async () => []) },
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  get default() {
    return mockPrisma;
  },
}));
vi.mock("../../lib/payments/wallet-freeze", () => ({
  isWalletFrozen: vi.fn(async () => false),
}));

import { readOrgDetail } from "@/lib/backoffice/org-detail";

it("marks whether the org still holds a verified claim for each provider's domain", async () => {
  mockPrisma.organization.findUnique.mockResolvedValue({
    id: "org_1",
    billingAccount: null,
    orgMemberships: [],
    _count: { orgMemberships: 0, contracts: 0, invoices: 0 },
  });
  mockPrisma.ssoProvider.findMany.mockResolvedValue([
    {
      providerId: "oidc-a",
      issuer: "i",
      domain: "acme.com",
      domainVerified: true,
    },
    {
      providerId: "oidc-b",
      issuer: "i",
      domain: "acme.org",
      domainVerified: false,
    },
  ]);
  mockPrisma.orgDomainClaim.findMany.mockResolvedValue([
    { domain: "acme.com" },
  ]);

  const org = await readOrgDetail("org_1");

  expect(mockPrisma.orgDomainClaim.findMany).toHaveBeenCalledWith({
    where: { organizationId: "org_1", verifiedAt: { not: null } },
    select: { domain: true },
  });
  expect(org?.ssoProviders.map((p) => [p.providerId, p.claimVerified])).toEqual(
    [
      ["oidc-a", true],
      ["oidc-b", false],
    ],
  );
});
