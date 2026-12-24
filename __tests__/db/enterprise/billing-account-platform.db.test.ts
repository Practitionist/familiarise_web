/**
 * The platform's credit door on real Postgres: an ADMIN on a fresh session writes the
 * account and audit rows together, and a refusal writes neither.
 */
import { describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";

import { PATCH } from "../../../app/api/admin/organizations/[orgId]/billing-account/route";
import { toPlain } from "../../../lib/data/serialize";
import prisma from "../../../lib/prisma";
import { seedUser } from "../seed";
import {
  auditActions,
  jsonRequest,
  seedSponsorOrg,
  signIn,
  type SponsorOrg,
} from "./harness-sponsor";

vi.mock("../../../lib/auth-server", async () =>
  (
    await vi.importActual<typeof import("../harness-signed-in")>(
      "../harness-signed-in",
    )
  ).authServerMock(),
);
// The expected-user header has no request scope here.
vi.mock("next/headers.js", () => ({ headers: async () => new Headers() }));

async function seedWalletOrg(walletPaise: number) {
  const org = await seedSponsorOrg();
  await prisma.billingAccount.update({
    where: { id: org.billingAccountId },
    data: {
      fundingSource: "WALLET",
      walletBalancePaise: BigInt(walletPaise),
    },
  });
  const admin = await seedUser("ADMIN");
  signIn(admin.userId, { role: "ADMIN" });
  return { org, adminId: admin.userId };
}

const verifyDomain = (org: SponsorOrg) =>
  prisma.orgDomainClaim.create({
    data: {
      organizationId: org.orgId,
      domain: `${randomUUID()}.example.invalid`,
      verificationToken: randomUUID(),
      verifiedAt: new Date(),
    },
  });

const patch = (org: SponsorOrg, body: object) =>
  PATCH(jsonRequest("PATCH", { reason: "Credit terms agreed", ...body }), {
    params: Promise.resolve({ orgId: org.orgId }),
  });

const account = async (org: SponsorOrg) =>
  toPlain(
    await prisma.billingAccount.findUniqueOrThrow({
      where: { id: org.billingAccountId },
    }),
  );

const opsRows = (org: SponsorOrg) =>
  prisma.opsActionLog.findMany({ where: { targetId: org.billingAccountId } });

describe("PATCH the billing account from the back office", () => {
  it("switches an empty wallet to INVOICE with a limit, writing both trails", async () => {
    const { org, adminId } = await seedWalletOrg(0);
    await verifyDomain(org);

    const res = await patch(org, {
      fundingSource: "INVOICE",
      creditLimitPaise: 2_000_000,
    });

    expect(res.status).toBe(200);
    expect(await account(org)).toMatchObject({
      fundingSource: "INVOICE",
      walletBalancePaise: null,
      creditLimitPaise: 2_000_000,
    });
    expect(await opsRows(org)).toEqual([
      expect.objectContaining({
        actorUserId: adminId,
        action: "billing-account.update",
        reason: "Credit terms agreed",
        before: { fundingSource: "WALLET", creditLimitPaise: null },
        after: { fundingSource: "INVOICE", creditLimitPaise: 2_000_000 },
      }),
    ]);
    const actors = await prisma.orgAuditLog.findMany({
      where: { organizationId: org.orgId },
      select: { actorOrgMembershipId: true },
    });
    expect(actors).toEqual([
      { actorOrgMembershipId: `__admin_stub_${adminId}` },
      { actorOrgMembershipId: `__admin_stub_${adminId}` },
    ]);
  });

  it("refuses INVOICE funding over a wallet balance or without a verified domain", async () => {
    const funded = await seedWalletOrg(5_000);
    await verifyDomain(funded.org);
    const before = await account(funded.org);
    const balance = await patch(funded.org, { fundingSource: "INVOICE" });
    expect(await balance.json()).toMatchObject({
      code: "WALLET_BALANCE_NOT_EMPTY",
    });
    expect(await account(funded.org)).toEqual(before);

    const { org } = await seedWalletOrg(0);
    const unverified = await account(org);
    const res = await patch(org, {
      fundingSource: "INVOICE",
      creditLimitPaise: 100,
    });
    expect(await res.json()).toMatchObject({
      code: "DOMAIN_VERIFICATION_REQUIRED",
    });
    expect(await account(org)).toEqual(unverified);
    expect(await opsRows(org)).toEqual([]);
    expect(await auditActions(org.orgId)).toEqual([]);
  });

  it("refuses the Owner and a stale admin session", async () => {
    const { org, adminId } = await seedWalletOrg(0);
    const before = await account(org);

    signIn(org.owner.userId);
    expect((await patch(org, { creditLimitPaise: 100 })).status).toBe(403);
    signIn(adminId, {
      role: "ADMIN",
      createdAt: new Date(Date.now() - 60 * 60_000),
    });
    const stale = await patch(org, { creditLimitPaise: 100 });
    expect(await stale.json()).toMatchObject({ code: "REAUTH_REQUIRED" });

    expect(await account(org)).toEqual(before);
    expect(await opsRows(org)).toEqual([]);
  });
});
