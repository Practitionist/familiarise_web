/**
 * Releasing a domain on real Postgres, with the real gates: enforcement needs a
 * proven provider to survive, and a released approval carries no proof.
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import { DELETE } from "../../../app/api/organizations/[orgId]/domain-claims/[domain]/route";
import prisma from "../../../lib/prisma";
import { lookupEnforcedOrg } from "../../../lib/sso/enforce-session";
import { jsonRequest, seedSponsorOrg } from "./harness-sponsor";

vi.mock("../../../lib/auth-server", async () =>
  (
    await vi.importActual<typeof import("../harness-signed-in")>(
      "../harness-signed-in",
    )
  ).authServerMock(),
);

/** An enforcing org with one verified domain and one approved provider per entry. */
async function seedEnforcing(proven: boolean[]) {
  const org = await seedSponsorOrg();
  await prisma.organizationSSOSettings.create({
    data: { organizationId: org.orgId, enforceSSO: true },
  });
  const sites = await Promise.all(
    proven.map(async (isProven) => {
      const id = randomUUID().slice(0, 8);
      const domain = `${id}.example.invalid`;
      await prisma.orgDomainClaim.create({
        data: { organizationId: org.orgId, domain, verifiedAt: new Date() },
      });
      await prisma.ssoProvider.create({
        data: {
          organizationId: org.orgId,
          providerId: `oidc-${id}`,
          issuer: `https://idp.${domain}`,
          domain,
          domainVerified: true,
          ...(isProven && {
            provenAt: new Date(),
            provenByUserId: org.owner.userId,
          }),
        },
      });
      return { domain, providerId: `oidc-${id}` };
    }),
  );
  return { orgId: org.orgId, sites };
}

const release = (orgId: string, domain: string) =>
  DELETE(jsonRequest("DELETE"), {
    params: Promise.resolve({ orgId, domain }),
  });

const provider = (providerId: string) =>
  prisma.ssoProvider.findFirstOrThrow({
    where: { providerId },
    select: { domainVerified: true, provenAt: true, provenByUserId: true },
  });

describe("releasing a domain while SSO is enforced", () => {
  it("is refused when no proven provider would remain", async () => {
    const { orgId, sites } = await seedEnforcing([true, false]);

    const res = await release(orgId, sites[0]!.domain);

    expect(res.status).toBe(409);
    expect(await provider(sites[0]!.providerId)).toMatchObject({
      domainVerified: true,
    });
    expect(await lookupEnforcedOrg(prisma, sites[0]!.domain)).not.toBeNull();
  });

  it("drops the proof with the approval, so a new approval is proven again", async () => {
    const { orgId, sites } = await seedEnforcing([true, true]);

    expect((await release(orgId, sites[0]!.domain)).status).toBe(204);

    expect(await provider(sites[0]!.providerId)).toEqual({
      domainVerified: false,
      provenAt: null,
      provenByUserId: null,
    });
    expect(await lookupEnforcedOrg(prisma, sites[1]!.domain)).not.toBeNull();
  });
});
