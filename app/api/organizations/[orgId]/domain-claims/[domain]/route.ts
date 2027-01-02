/**
 * DELETE /api/organizations/[orgId]/domain-claims/[domain]
 *
 * Releases a previously-claimed domain. The URL path uses the domain
 * string directly (after URI-decode) rather than the row uuid, so an
 * admin can hit `DELETE .../domain-claims/wipro.com` without first having
 * to look up the row id.
 *
 * Releasing revokes the approval and proof of the org's SSO providers that cover
 * this domain, and is refused when that would leave SSO enforced with no
 * approved, proven provider.
 */

import * as Sentry from "@sentry/nextjs";
import { NextResponse, type NextRequest } from "next/server";
import prisma from "@/lib/prisma";
import { requireOrgAccess } from "@/lib/auth-helpers";
import { requireFreshSession } from "@/lib/auth/step-up";
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";
import { providerDomains } from "@/lib/sso/domains";

export async function DELETE(
  _req: NextRequest,
  {
    params,
  }: {
    params: Promise<{ orgId: string; domain: string }>;
  },
) {
  const { orgId, domain: rawDomain } = await params;
  const domain = decodeURIComponent(rawDomain).toLowerCase().trim();
  const access = await requireOrgAccess(orgId, {
    permission: "identity.manage",
    // Unverified orgs may release a domain claim before verification (requireActive: true omitted; SUSPENDED rejected below).
  });
  if (access.error) return access.error;
  const stale = requireFreshSession(access.session);
  if (stale) return stale;
  if (access.org?.status === "SUSPENDED") {
    return NextResponse.json(
      {
        error: "ORG_NOT_ACTIVE",
        message:
          "Domain claims cannot be modified while the organization is suspended.",
        status: access.org.status,
      },
      { status: 409 },
    );
  }

  try {
    await prisma.$transaction(async (tx) => {
      const claim = await tx.orgDomainClaim.findUnique({
        where: {
          organizationId_domain: {
            organizationId: orgId,
            domain,
          },
        },
      });
      if (!claim || claim.organizationId !== orgId) {
        throw Object.assign(new Error("Domain claim not found"), {
          httpStatus: 404,
        });
      }

      // A provider's approval rests on this claim, so releasing it revokes
      // the approval in the same transaction; a revoked provider must be
      // approved and proven again.
      const approved = await tx.ssoProvider.findMany({
        where: { organizationId: orgId, domainVerified: true },
        select: { providerId: true, domain: true, provenAt: true },
      });
      const unapproved = approved
        .filter((p) => providerDomains(p.domain).includes(domain))
        .map((p) => p.providerId);
      const provenRemains = approved.some(
        (p) => p.provenAt !== null && !unapproved.includes(p.providerId),
      );
      if (unapproved.length > 0 && !provenRemains) {
        const settings = await tx.organizationSSOSettings.findUnique({
          where: { organizationId: orgId },
          select: { enforceSSO: true },
        });
        // Enforcement fails open without an approved, owner-proven provider.
        if (settings?.enforceSSO) {
          throw Object.assign(
            new Error(
              "Releasing this domain would revoke the last approved, proven SSO provider while SSO is enforced. Disable enforcement first.",
            ),
            { httpStatus: 409 },
          );
        }
      }

      await tx.orgDomainClaim.delete({
        where: {
          organizationId_domain: { organizationId: orgId, domain },
        },
      });
      if (unapproved.length > 0) {
        await tx.ssoProvider.updateMany({
          where: { organizationId: orgId, providerId: { in: unapproved } },
          data: {
            domainVerified: false,
            provenAt: null,
            provenByUserId: null,
          },
        });
      }

      await tx.orgAuditLog.create({
        data: {
          organizationId: orgId,
          actorOrgMembershipId: access.member.id,
          category: "SETTINGS",
          action: AUDIT_ACTIONS.SETTINGS.DOMAIN_RELEASED,
          description:
            unapproved.length > 0
              ? `Domain '${domain}' released; SSO provider approval revoked for ${unapproved.join(", ")}`
              : `Domain '${domain}' released`,
          details: { domain, unapprovedProviderIds: unapproved },
        },
      });
    });

    return new NextResponse(null, { status: 204 });
  } catch (err) {
    if (err instanceof Error && "httpStatus" in err) {
      const status = typeof err.httpStatus === "number" ? err.httpStatus : 500;
      return NextResponse.json({ error: err.message }, { status });
    }
    Sentry.captureException(
      err instanceof Error ? err : new Error(String(err)),
      { tags: { subsystem: "organizations" } },
    );
    throw err;
  }
}
