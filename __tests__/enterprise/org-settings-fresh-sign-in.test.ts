/**
 * @vitest-environment node
 */

/**
 * Changing who can sign in to an organisation, where its events go, or taking
 * its data out needs a sign-in of the last 15 minutes, and so do the two admin
 * doors that undo a credit or let held pay go.
 */

import { expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const stale = vi.hoisted(() => ({
  user: { id: "owner-1", role: "ADMIN", name: "Owner", email: "o@acme.test" },
  session: { id: "s-1", createdAt: new Date(Date.now() - 16 * 60_000) },
}));
vi.mock("@/lib/auth-helpers", () => ({
  requireOrgAccess: async () => ({
    session: stale,
    member: { id: "m-1", role: "OWNER" },
    org: { id: "org-1", name: "Acme", canHost: true, canSponsor: true },
  }),
  requireBackofficeSurface: async () => ({ session: stale }),
}));

import * as auditExport from "@/app/api/organizations/[orgId]/audit/export/route";
import * as downloadExport from "@/app/api/organizations/[orgId]/data-exports/[exportId]/download/route";
import * as dataExports from "@/app/api/organizations/[orgId]/data-exports/route";
import * as domain from "@/app/api/organizations/[orgId]/domain-claims/[domain]/route";
import * as verifyDomain from "@/app/api/organizations/[orgId]/domain-claims/[domain]/verify/route";
import * as domains from "@/app/api/organizations/[orgId]/domain-claims/route";
import * as provider from "@/app/api/organizations/[orgId]/sso/providers/[providerId]/route";
import * as providers from "@/app/api/organizations/[orgId]/sso/providers/route";
import * as sso from "@/app/api/organizations/[orgId]/sso/route";
import * as rotateSecret from "@/app/api/organizations/[orgId]/webhooks/[endpointId]/rotate-secret/route";
import * as webhook from "@/app/api/organizations/[orgId]/webhooks/[endpointId]/route";
import * as webhooks from "@/app/api/organizations/[orgId]/webhooks/route";
import * as reverseCredit from "@/app/api/admin/referrals/credits/[creditId]/reverse/route";
import * as topUpHold from "@/app/api/admin/earnings/top-up-hold/route";

type Door = (
  request: NextRequest,
  context: { params: Promise<never> },
) => Promise<Response>;
const door = (handler: unknown) => handler as Door;

it.each([
  ["switch enforcement", door(sso.PATCH), "PATCH"],
  ["add a provider", door(providers.POST), "POST"],
  ["change a provider", door(provider.PATCH), "PATCH"],
  ["delete a provider", door(provider.DELETE), "DELETE"],
  ["claim a domain", door(domains.POST), "POST"],
  ["verify a domain", door(verifyDomain.POST), "POST"],
  ["give up a domain", door(domain.DELETE), "DELETE"],
  ["add a webhook", door(webhooks.POST), "POST"],
  ["change a webhook", door(webhook.PATCH), "PATCH"],
  ["delete a webhook", door(webhook.DELETE), "DELETE"],
  ["rotate a webhook secret", door(rotateSecret.POST), "POST"],
  ["ask for a data export", door(dataExports.POST), "POST"],
  ["download a data export", door(downloadExport.GET), "GET"],
  ["download the activity log", door(auditExport.GET), "GET"],
  ["reverse a referral credit", door(reverseCredit.POST), "POST"],
  ["release a held top-up", door(topUpHold.POST), "POST"],
])("%s asks an old sign-in to confirm", async (_name, handler, method) => {
  const params = {
    orgId: "org-1",
    providerId: "p-1",
    domain: "acme.test",
    endpointId: "e-1",
    creditId: "c-1",
    exportId: "x-1",
  };
  const response = await handler(
    new NextRequest("http://x/api", {
      method,
      ...(!["GET", "DELETE"].includes(method) && { body: "{}" }),
    }),
    { params: Promise.resolve(params as never) },
  );
  expect(response.status).toBe(403);
  expect((await response.json()).code).toBe("REAUTH_REQUIRED");
});
