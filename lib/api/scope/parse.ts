/**
 * `?orgScope=` query-param parser for the personal-vs-org list APIs
 * (#674 / B1-hybrid). Single source of truth — every list endpoint that
 * supports the scope toggle calls into this helper.
 *
 * Three values, three roles:
 *   - `mine` (default)         — the caller's own data only
 *   - `<orgId>`                — data scoped to that org; caller must be
 *                                an active member of an org that still
 *                                exists (see ORG_SCOPE_READABLE_STATUSES)
 *   - `all`                    — admin-only union across all orgs +
 *                                personal; rejected for non-ADMIN/STAFF
 *
 * The #768 lockdown renamed the sentinels from `__personal__` /
 * `"personal"` to a single `"mine"` vocabulary. This file is now the only
 * definition of that vocabulary — the client-side mirror it used to share
 * with (`lib/dashboard/org-context-filter.ts`) was deleted once #1023
 * removed the last org-context switcher from the personal dashboards.
 */

import type { OrgMembership, OrgStatus } from "@prisma/client";

import { hasOrgPermission } from "@/lib/auth/org-permissions";
import { ADDRESSABLE_ORG_STATUSES } from "@/lib/enterprise/org-status";

export type Scope =
  | { kind: "personal" }
  | { kind: "org"; orgId: string }
  // #org-appts — org-scoped to ONE member's own participation (booked as a
  // learner OR delivered as an expert). Distinct from `org` (all-org, MANAGER+).
  // Server-constructed only (not `?orgScope=`-addressable).
  | { kind: "orgMember"; orgId: string; userId: string }
  | { kind: "all" };

export type ScopeResolution =
  | { ok: true; scope: Scope }
  | {
      ok: false;
      status: 400 | 403;
      code:
        | "INVALID_SCOPE"
        | "ORG_MEMBERSHIP_REQUIRED"
        | "ALL_REQUIRES_PRIVILEGED_ROLE"
        | "ORG_DEACTIVATED";
      message: string;
    };

/**
 * The `Organization.status` values a member may still read that org's rows
 * through `?orgScope=`.
 *
 * This is `ADDRESSABLE_ORG_STATUSES` (lib/enterprise/org-status.ts) verbatim —
 * the same tuple `requireOrgAccess` reads, so the two doors cannot drift:
 *
 *   - DEACTIVATED is the only exclusion. It is the terminal teardown status,
 *     documented as "treated as non-existent for billing + membership flows",
 *     and the org PATCH stamps it WITHOUT touching OrgMembership rows — so an
 *     ACTIVE membership outlives the org and used to keep the personal
 *     `?orgScope=` door open forever after the org was gone.
 *   - SUSPENDED is deliberately INCLUDED. Its documented posture is
 *     "members lose access to org-scoped flows; existing bookings keep
 *     running", and ADDRESSABLE_ORG_STATUSES spells out why the read half
 *     stays: an OWNER must be able to open the org to find and fix the cause.
 *     A member who can still see the sessions they are booked into is what
 *     "existing bookings keep running" means.
 *   - PENDING_VERIFICATION is a pre-verification grace state, not a sanction;
 *     its members book and read normally.
 */
export const ORG_SCOPE_READABLE_STATUSES: OrgStatus[] = [
  ...ADDRESSABLE_ORG_STATUSES,
];

/** True when a member of an org in this status may still read its data. */
export function isOrgReadableForScope(
  status: OrgStatus | null | undefined,
): boolean {
  return !!status && ORG_SCOPE_READABLE_STATUSES.includes(status);
}

export interface ResolveScopeContext {
  /** The raw `?orgScope=` value from the URL (or `undefined`). */
  raw: string | null | undefined;
  /**
   * Active org memberships for the calling user. `role` is required: the
   * `org` scope carries NO user filter, so granting it is equivalent to
   * granting `operations.read` and must be gated on the member's role.
   */
  memberships: (Pick<OrgMembership, "organizationId" | "status" | "role"> & {
    orgStatus?: OrgStatus | null;
    organization?: { status: OrgStatus } | null;
  })[];
  /**
   * `Organization.status` for the org named by `raw`.
   *
   * Callers typically supply this via `membership.organization.status` by
   * selecting `organization: { select: { status: true } }` when pre-fetching
   * memberships, or directly via `ctx.orgStatus` / `membership.orgStatus`.
   *
   * `null` means the org row is gone, and is refused like DEACTIVATED.
   */
  orgStatus?: OrgStatus | null;
  /** Top-level PlatformRole — used to gate `?orgScope=all`. */
  userRole: string | null | undefined;
  /** Caller's user id — needed to build the `orgMember` downgrade below. */
  userId: string;
  /**
   * Opt-in for endpoints that are already self-scoped to the caller's
   * own data (e.g. `/api/dashboard/consultee/<myId>/events` — the route
   * authz already rejects requests for someone else's profile). For
   * those, `?orgScope=all` just means "personal + every org I belong
   * to" — no cross-tenant leak is possible, so the admin gate is
   * unnecessary and was the reason learners couldn't see their full
   * activity in one view. Cross-tenant endpoints (e.g. /api/appointments,
   * /api/appointments) leave this false and keep the admin restriction.
   */
  allowAllForOwner?: boolean;
}

const PRIVILEGED_USER_ROLES = new Set(["ADMIN", "STAFF"]);

/**
 * Parse + authorize a `?orgScope=` value. Returns either the resolved
 * scope or a structured error the route can map to a 400/403 response.
 *
 * Default (no param) is `personal` — backwards-compatible with every
 * pre-#674 list endpoint.
 */
export function resolveOrgScope(ctx: ResolveScopeContext): ScopeResolution {
  const raw = ctx.raw?.trim();
  // Accept both "mine" (canonical) and the legacy "personal" sentinel for
  // a deprecation grace window — drop "personal" in v1.1.
  if (!raw || raw === "mine" || raw === "personal") {
    return { ok: true, scope: { kind: "personal" } };
  }
  if (raw === "all") {
    const isPrivileged =
      ctx.userRole && PRIVILEGED_USER_ROLES.has(ctx.userRole);
    if (!isPrivileged && !ctx.allowAllForOwner) {
      return {
        ok: false,
        status: 403,
        code: "ALL_REQUIRES_PRIVILEGED_ROLE",
        message:
          "?orgScope=all is reserved for ADMIN / STAFF users; pass `personal` or a specific orgId.",
      };
    }
    return { ok: true, scope: { kind: "all" } };
  }

  // Treat anything else as an orgId. Reject if the caller has no active
  // membership at that org (cross-tenant IDOR guard).
  const orgId = raw;
  const membership = ctx.memberships.find(
    (m) => m.organizationId === orgId && m.status === "ACTIVE",
  );
  if (!membership) {
    return {
      ok: false,
      status: 403,
      code: "ORG_MEMBERSHIP_REQUIRED",
      message: `You are not an active member of org ${orgId}.`,
    };
  }

  // An ACTIVE membership is not evidence that the ORG still exists. The
  // deactivate flow (`PATCH /api/organizations/[orgId]`) stamps
  // `DEACTIVATED` + `deletedAt` and leaves OrgMembership rows untouched.
  // Refuse rather than downgrade to the caller's own rows: DEACTIVATED is
  // terminal, so the org is not coming back, and a downgrade would leave a
  // dead tenant addressable. SUSPENDED is not this branch — see
  // ORG_SCOPE_READABLE_STATUSES for why it stays readable.
  const effectiveOrgStatus =
    ctx.orgStatus !== undefined
      ? ctx.orgStatus
      : membership.orgStatus !== undefined
        ? membership.orgStatus
        : membership.organization !== undefined
          ? (membership.organization?.status ?? null)
          : undefined;
  if (
    effectiveOrgStatus !== undefined &&
    !isOrgReadableForScope(effectiveOrgStatus)
  ) {
    return {
      ok: false,
      status: 403,
      code: "ORG_DEACTIVATED",
      // The same sentence requireOrgAccess answers with, so a client that
      // already handles the org door does not need a second message.
      message: "Organization has been deactivated",
    };
  }

  // OrgMembership alone is NOT enough. The `org` scope applies no user filter —
  // `buildWhere` returns rows for the whole org — so handing it to any active
  // member let a plain LEARNER read the org's entire appointment, document and
  // recording feed via `?orgScope=<orgId>`. The org-scoped sibling routes
  // (/api/organizations/[orgId]/...) all require `operations.read` for the
  // same rows; this is the same gate on the other door.
  //
  // Below that bar the request still has an honest answer — "my own rows in
  // this org" — so it downgrades to `orgMember` rather than 403ing. That is
  // what a learner passing their own org id actually means.
  if (!hasOrgPermission(membership, "operations.read")) {
    return {
      ok: true,
      scope: { kind: "orgMember", orgId, userId: ctx.userId },
    };
  }

  return { ok: true, scope: { kind: "org", orgId } };
}

/**
 * Exhaustiveness guard for `Scope`.
 *
 * Every `buildWhere` in this directory used to end in a bare `return base`,
 * which is the `all` (admin/staff) arm — no filter, every tenant. That made
 * the helpers fail OPEN by construction: the `orgMember` kind fell through it
 * for months as a latent leak, and any kind added later would do the same
 * silently. Calling this in the final position turns that into a compile
 * error when a variant is added, and a thrown error rather than a
 * platform-wide result set if one somehow reaches it at runtime.
 */
export function assertNeverScope(scope: never): never {
  throw new Error(
    `Unhandled scope kind: ${JSON.stringify(scope)}. Scoped list helpers must fail closed.`,
  );
}

/**
 * The organization a scope is pinned to, or `null` when it spans every org
 * (`all`) or none (`personal`). `org` and `orgMember` both pin; the
 * caller's own-rows narrowing for `orgMember` is applied by the route.
 */
export function scopeOrgId(scope: Scope): string | null {
  switch (scope.kind) {
    case "personal":
    case "all":
      return null;
    case "org":
    case "orgMember":
      return scope.orgId;
    default:
      return assertNeverScope(scope);
  }
}

/**
 * Project a `Scope` onto a row's `organizationId` column: personal pins
 * `null`, `org`/`orgMember` pin the org, and `all` (admin/staff) returns
 * `undefined`, which Prisma reads as no filter. An unknown kind throws.
 */
export function scopeToWhereOrgId(
  scope: Scope,
): { organizationId: string | null } | undefined {
  switch (scope.kind) {
    case "personal":
      return { ...PERSONAL_PLAN_HOST };
    case "org":
    case "orgMember":
      return { organizationId: scope.orgId };
    case "all":
      return undefined;
    default:
      return assertNeverScope(scope);
  }
}

/**
 * The same projection onto a catalog plan's HOST org. A consultant's
 * personal work is every booking on a plan no org hosts, whatever org the
 * buyer's booking is tagged to (a sponsor tag is a funding rail, not a host).
 */
export const scopeToPlanHostWhere = scopeToWhereOrgId;

/** A consultant's personal side of the plan-host split: plans no org hosts. */
export const PERSONAL_PLAN_HOST = { organizationId: null } as const;

/** The org side of the plan-host split: plans hosted by any org still readable. */
export const READABLE_ORG_PLAN_HOST = {
  organizationId: { not: null },
  organization: { is: { status: { in: ORG_SCOPE_READABLE_STATUSES } } },
} as const;
