/**
 * GET   /api/organizations/[orgId]/sso
 * PATCH /api/organizations/[orgId]/sso
 *
 * Org-level SSO settings (separate from the individual IdP configs under
 * /sso/providers). This endpoint governs:
 *   - enforceSSO               — require SSO on every enforceable domain
 *   - defaultPersonaForAutoJoin — persona a newly auto-joined MEMBER takes
 *
 * Which domains are enforced is not a setting: it is the org's verified
 * OrgDomainClaim rows that an approved provider covers.
 *
 * Settings are upserted on PATCH — the record exists 1:1 with Organization,
 * and missing == defaults (no enforcement / LEARNER persona).
 */

import * as Sentry from "@sentry/nextjs";
import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import prisma, { type Tx } from "@/lib/prisma";
import { requireOrgAccess } from "@/lib/auth-helpers";
import { requireFreshSession } from "@/lib/auth/step-up";
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";
import { JitDefaultPersonaSchema } from "@/lib/labels/org-labels";
import {
  DomainVerificationRequiredError,
  hasVerifiedDomain,
} from "@/lib/enterprise/governance";
import { deriveCallbackUrl } from "@/lib/sso/derive-urls";
import { revokeEnforcedDomainSessions } from "@/lib/sso/session-sweeps";
import {
  stampSessionEnds,
  type EndedSessions,
} from "@/lib/auth/session-access-log";
import {
  countProvenProviders,
  SSO_NOT_PROVEN_MESSAGE,
} from "@/lib/sso/provider-proof";

const PatchBodySchema = z
  .object({
    enforceSSO: z.boolean().optional(),
    // A JIT join is always role MEMBER, locked to the LEARNER persona;
    // operators promote new members after first sign-in. See
    // docs/enterprise/20-iam-and-security/01-sso-and-authentication.md.
    defaultPersonaForAutoJoin: JitDefaultPersonaSchema.optional(),
    // Optimistic-lock clock. When present, a concurrent admin PATCH that
    // already bumped the version 409s instead of silently clobbering.
    expectedVersion: z.coerce.number().int().min(1).optional(),
  })
  .refine((v) => Object.keys(v).some((k) => k !== "expectedVersion"), {
    message: "PATCH body must contain at least one field",
  });

type PatchBody = z.infer<typeof PatchBodySchema>;
type SsoSettingsRow = NonNullable<
  Awaited<ReturnType<typeof prisma.organizationSSOSettings.findUnique>>
>;

// Optimistic lock — two admins editing SSO settings from stale tabs would
// last-write-wins the enforcement/domain config without this. The version bump
// is UNCONDITIONAL on any settings write to an existing row: it is the increment
// (not the caller's expectedVersion) that makes a concurrent stale writer's CAS
// miss. expectedVersion only gates the 409 conflict check — a client that
// supplies it opts into failing fast, but omitting it must never silently bypass
// the clock. The create path is guarded by the organizationId unique constraint.
async function enforceSsoVersionLock(
  tx: Tx,
  orgId: string,
  existing: SsoSettingsRow,
  expectedVersion: number | undefined,
): Promise<void> {
  const cas = await tx.organizationSSOSettings.updateMany({
    where: {
      organizationId: orgId,
      ...(expectedVersion !== undefined && { version: expectedVersion }),
    },
    data: { version: { increment: 1 } },
  });
  if (cas.count === 0) {
    throw Object.assign(
      new Error(
        "SSO settings were changed in another session — reload and retry",
      ),
      {
        httpStatus: 409,
        code: "VERSION_CONFLICT",
        currentVersion: existing.version,
      },
    );
  }
}

// Enforcement only bites through an approved provider, and only one an OWNER
// has signed in through is known to work.
async function assertEnforceSsoIsSafe(
  tx: Tx,
  orgId: string,
  body: PatchBody,
): Promise<void> {
  if (body.enforceSSO !== true) return;
  const approved = await tx.ssoProvider.count({
    where: { organizationId: orgId, domainVerified: true },
  });
  if (approved === 0) {
    throw Object.assign(
      new Error(
        "Cannot enforce SSO until at least one SSO provider has been approved.",
      ),
      { httpStatus: 409 },
    );
  }
  if ((await countProvenProviders(tx, orgId)) === 0) {
    throw Object.assign(new Error(SSO_NOT_PROVEN_MESSAGE), {
      httpStatus: 409,
      code: "SSO_NOT_PROVEN",
    });
  }
}

// PR-1d / #675: SSO settings (the high-impact ones — enforcement + auto-join)
// require a verified domain. Without this gate any org could enforce SSO against
// an unverified domain and lock out members of a third-party org that happens to
// share the email suffix.
async function assertSensitiveChangeVerified(
  tx: Tx,
  orgId: string,
  body: PatchBody,
): Promise<void> {
  if (body.enforceSSO === true && !(await hasVerifiedDomain(tx, orgId))) {
    throw new DomainVerificationRequiredError("SSO");
  }
}

function upsertSsoSettings(tx: Tx, orgId: string, body: PatchBody) {
  return tx.organizationSSOSettings.upsert({
    where: { organizationId: orgId },
    create: {
      organizationId: orgId,
      enforceSSO: body.enforceSSO ?? false,
      defaultPersonaForAutoJoin: body.defaultPersonaForAutoJoin ?? "LEARNER",
    },
    update: {
      ...(body.enforceSSO !== undefined && { enforceSSO: body.enforceSSO }),
      ...(body.defaultPersonaForAutoJoin !== undefined && {
        defaultPersonaForAutoJoin: body.defaultPersonaForAutoJoin,
      }),
    },
  });
}

// SSO_ENABLED/DISABLED specifically fires on enforceSSO flips, not generic
// setting edits.
function resolveSsoAuditAction(
  existing: SsoSettingsRow | null,
  body: PatchBody,
) {
  const ssoStateChanged =
    body.enforceSSO !== undefined &&
    body.enforceSSO !== (existing?.enforceSSO ?? false);
  if (!ssoStateChanged) return AUDIT_ACTIONS.SETTINGS.SETTINGS_CHANGED;
  return body.enforceSSO
    ? AUDIT_ACTIONS.SETTINGS.SSO_ENABLED
    : AUDIT_ACTIONS.SETTINGS.SSO_DISABLED;
}

async function writeSsoAuditLog(
  tx: Tx,
  params: {
    orgId: string;
    actorOrgMembershipId: string;
    existing: SsoSettingsRow | null;
    next: SsoSettingsRow;
    body: PatchBody;
  },
): Promise<void> {
  const { orgId, actorOrgMembershipId, existing, next, body } = params;
  await tx.orgAuditLog.create({
    data: {
      organizationId: orgId,
      actorOrgMembershipId,
      category: "SETTINGS",
      action: resolveSsoAuditAction(existing, body),
      description: "SSO settings updated",
      details: {
        from: {
          enforceSSO: existing?.enforceSSO ?? false,
          defaultPersonaForAutoJoin:
            existing?.defaultPersonaForAutoJoin ?? "LEARNER",
        },
        to: {
          enforceSSO: next.enforceSSO,
          defaultPersonaForAutoJoin: next.defaultPersonaForAutoJoin,
        },
      },
    },
  });
}

// Maps known/expected errors to their JSON response; returns null for
// unexpected errors so the caller can capture + rethrow.
function buildKnownSsoErrorResponse(err: unknown): NextResponse | null {
  if (err instanceof DomainVerificationRequiredError) {
    return NextResponse.json(
      { error: err.message, code: err.code },
      { status: err.httpStatus },
    );
  }
  if (err instanceof Error && "httpStatus" in err) {
    const status = typeof err.httpStatus === "number" ? err.httpStatus : 500;
    // VERSION_CONFLICT carries currentVersion so the client can
    // refetch-and-retry without an extra GET.
    const code =
      "code" in err && typeof err.code === "string" ? err.code : undefined;
    const currentVersion =
      "currentVersion" in err && typeof err.currentVersion === "number"
        ? err.currentVersion
        : undefined;
    return NextResponse.json(
      {
        error: err.message,
        ...(code && { code }),
        ...(currentVersion !== undefined && { currentVersion }),
      },
      { status },
    );
  }
  return null;
}

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ orgId: string }> },
) {
  const { orgId } = await params;
  // #1527 P0-4 — identity.read (OWNER + MAINTAINER), was a MANAGER rank
  // floor that admitted BILLING_ADMIN; secrets stay OWNER-only below.
  const access = await requireOrgAccess(orgId, {
    readOnly: true,
    permission: "identity.read",
  });
  if (access.error) return access.error;

  const [settings, providers, claims] = await Promise.all([
    prisma.organizationSSOSettings.findUnique({
      where: { organizationId: orgId },
    }),
    prisma.ssoProvider.findMany({
      where: { organizationId: orgId },
      select: {
        id: true,
        providerId: true,
        issuer: true,
        domain: true,
        domainVerified: true,
        provenAt: true,
      },
    }),
    prisma.orgDomainClaim.findMany({
      where: { organizationId: orgId },
      select: { id: true, domain: true, claimedAt: true },
    }),
  ]);

  // The secret envelope is never read here; the detail route reports a row
  // whose config cannot be decrypted.
  return NextResponse.json({
    settings: settings ?? {
      organizationId: orgId,
      enforceSSO: false,
      defaultPersonaForAutoJoin: "LEARNER",
      version: 1,
    },
    providers: providers.map((provider) => ({
      ...provider,
      providerType: "oidc" as const,
      callbackUrl: deriveCallbackUrl(provider.providerId),
    })),
    domainClaims: claims,
  });
}

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ orgId: string }> },
) {
  const { orgId } = await params;
  const access = await requireOrgAccess(orgId, {
    permission: "identity.manage",
    requireActive: true,
  });
  if (access.error) return access.error;
  const stale = requireFreshSession(access.session);
  if (stale) return stale;

  const raw = await req.json().catch(() => null);
  const parsed = PatchBodySchema.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid body", detail: parsed.error.flatten() },
      { status: 400 },
    );
  }
  const body = parsed.data;

  try {
    let endedSessions: EndedSessions[] = [];
    const updated = await prisma.$transaction(async (tx) => {
      const existing = await tx.organizationSSOSettings.findUnique({
        where: { organizationId: orgId },
      });

      if (existing) {
        await enforceSsoVersionLock(tx, orgId, existing, body.expectedVersion);
      }
      await assertEnforceSsoIsSafe(tx, orgId, body);
      await assertSensitiveChangeVerified(tx, orgId, body);

      const next = await upsertSsoSettings(tx, orgId, body);
      if (body.enforceSSO === true && !(existing?.enforceSSO ?? false)) {
        const swept = await revokeEnforcedDomainSessions(tx, orgId, {
          keepSessionId: access.session.session.id,
        });
        endedSessions = swept.ended;
      }
      await writeSsoAuditLog(tx, {
        orgId,
        actorOrgMembershipId: access.member.id,
        existing,
        next,
        body,
      });

      return next;
    });
    await stampSessionEnds(endedSessions);

    return NextResponse.json({ settings: updated });
  } catch (err) {
    const known = buildKnownSsoErrorResponse(err);
    if (known) return known;
    Sentry.captureException(
      err instanceof Error ? err : new Error(String(err)),
      { tags: { subsystem: "enterprise" } },
    );
    throw err;
  }
}
