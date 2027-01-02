/**
 * @vitest-environment node
 */

/**
 * One domain truth (D20/D21): enforcement covers the org's verified
 * OrgDomainClaims and only bites through a staff-approved provider, so the
 * routes refuse to leave enforcement on with no approved provider.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../lib/novu/org-workflows", () => ({
  notifyOrgSsoProviderDeleted: vi.fn(async () => undefined),
}));
vi.mock("../../lib/auth-helpers", () => ({
  requireOrgAccess: vi.fn(async function () {
    return {
      member: { id: "m_1" },
      org: { name: "Acme" },
      session: {
        session: { createdAt: new Date() },
        user: { name: "Owner", email: "o@acme.com" },
      },
    };
  }),
}));
vi.mock("../../lib/enterprise/governance", () => ({
  DomainVerificationRequiredError: class extends Error {},
  hasVerifiedDomain: vi.fn(async () => true),
}));

const tx = vi.hoisted(() => ({
  ssoProvider: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    count: vi.fn(),
    delete: vi.fn(),
    updateMany: vi.fn(),
  },
  organizationSSOSettings: {
    findUnique: vi.fn(),
    updateMany: vi.fn(),
    upsert: vi.fn(),
  },
  orgDomainClaim: { findUnique: vi.fn(), delete: vi.fn() },
  orgAuditLog: { create: vi.fn() },
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: { $transaction: async (fn: (t: unknown) => unknown) => fn(tx) },
}));

import { NextRequest } from "next/server";
import { DELETE as deleteProvider } from "@/app/api/organizations/[orgId]/sso/providers/[providerId]/route";
import { PATCH as patchSettings } from "@/app/api/organizations/[orgId]/sso/route";
import { DELETE as releaseDomain } from "@/app/api/organizations/[orgId]/domain-claims/[domain]/route";

const req = (method: string, body?: unknown) =>
  new NextRequest("https://x.test/api", {
    method,
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });

beforeEach(() => {
  vi.clearAllMocks();
  tx.organizationSSOSettings.findUnique.mockResolvedValue({
    enforceSSO: true,
    version: 1,
  });
  tx.organizationSSOSettings.updateMany.mockResolvedValue({ count: 1 });
});

describe("DELETE provider", () => {
  const call = () =>
    deleteProvider(req("DELETE"), {
      params: Promise.resolve({ orgId: "org_1", providerId: "oidc-a" }),
    });

  beforeEach(() => {
    tx.ssoProvider.findFirst.mockResolvedValue({
      id: "row_a",
      domain: "acme.com",
      issuer: "https://idp",
      domainVerified: true,
    });
  });

  it("refuses to delete the last approved, proven provider while SSO is enforced", async () => {
    tx.ssoProvider.count.mockResolvedValue(0);
    const res = await call();
    expect(res.status).toBe(409);
    expect(tx.ssoProvider.count).toHaveBeenCalledWith({
      where: {
        organizationId: "org_1",
        domainVerified: true,
        provenAt: { not: null },
        id: { not: "row_a" },
      },
    });
    expect(tx.ssoProvider.delete).not.toHaveBeenCalled();
  });

  it("deletes when another proven provider remains", async () => {
    tx.ssoProvider.count.mockResolvedValue(1);
    const res = await call();
    expect(res.status).toBe(204);
    expect(tx.ssoProvider.delete).toHaveBeenCalledWith({
      where: { id: "row_a" },
    });
  });
});

describe("PATCH settings", () => {
  const call = (body: unknown) =>
    patchSettings(req("PATCH", body), {
      params: Promise.resolve({ orgId: "org_1" }),
    });

  it("refuses to enforce SSO before any provider is approved", async () => {
    tx.ssoProvider.count.mockResolvedValue(0);
    const res = await call({ enforceSSO: true });
    expect(res.status).toBe(409);
    expect(tx.ssoProvider.count).toHaveBeenCalledWith({
      where: { organizationId: "org_1", domainVerified: true },
    });
    expect(tx.organizationSSOSettings.upsert).not.toHaveBeenCalled();
  });

  it("rejects the removed allowedEmailDomains field as an empty body", async () => {
    const res = await call({ allowedEmailDomains: ["acme.com"] });
    expect(res.status).toBe(400);
  });
});

describe("DELETE domain claim (D21)", () => {
  const call = () =>
    releaseDomain(req("DELETE"), {
      params: Promise.resolve({ orgId: "org_1", domain: "acme.com" }),
    });

  beforeEach(() => {
    tx.orgDomainClaim.findUnique.mockResolvedValue({
      organizationId: "org_1",
      domain: "acme.com",
    });
  });

  it("revokes provider approval for the domain in the same transaction and logs it", async () => {
    tx.organizationSSOSettings.findUnique.mockResolvedValue({
      enforceSSO: false,
    });
    tx.ssoProvider.findMany.mockResolvedValue([
      { providerId: "oidc-a", domain: "acme.co.in,acme.com" },
    ]);

    const res = await call();

    expect(res.status).toBe(204);
    expect(tx.orgDomainClaim.delete).toHaveBeenCalledWith({
      where: {
        organizationId_domain: { organizationId: "org_1", domain: "acme.com" },
      },
    });
    expect(tx.ssoProvider.updateMany).toHaveBeenCalledWith({
      where: { organizationId: "org_1", providerId: { in: ["oidc-a"] } },
      data: { domainVerified: false, provenAt: null, provenByUserId: null },
    });
    expect(tx.orgAuditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: "DOMAIN_RELEASED",
        details: { domain: "acme.com", unapprovedProviderIds: ["oidc-a"] },
      }),
    });
  });

  it("refuses when it would revoke the last approved provider under enforcement", async () => {
    tx.ssoProvider.findMany.mockResolvedValue([
      { providerId: "oidc-a", domain: "acme.com" },
    ]);

    const res = await call();

    expect(res.status).toBe(409);
    expect(tx.orgDomainClaim.delete).not.toHaveBeenCalled();
    expect(tx.ssoProvider.updateMany).not.toHaveBeenCalled();
  });

  it("leaves other domains' providers alone", async () => {
    tx.ssoProvider.findMany.mockResolvedValue([
      { providerId: "oidc-b", domain: "acme.org" },
    ]);

    const res = await call();

    expect(res.status).toBe(204);
    expect(tx.ssoProvider.updateMany).not.toHaveBeenCalled();
  });
});
