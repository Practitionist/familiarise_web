import { NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { isPrivileged } from "@/lib/auth-helpers";
import { resolveOrgScope, scopeOrgId, type Scope } from "./parse";

/** The orgs a user may address through `?orgScope=`: their active memberships, with each org's status. */
export function readScopeMemberships(userId: string) {
  return prisma.orgMembership.findMany({
    where: { userId, status: "ACTIVE" },
    select: {
      organizationId: true,
      status: true,
      role: true,
      organization: { select: { status: true } },
    },
  });
}

/**
 * Resolves `?orgScope=` for a list endpoint that is already locked to the
 * caller's own data, so `all` is open to every role. On refusal `response` is
 * the 400/403 the route returns as is. `membershipUserId` names whose
 * memberships bound the orgs (the caller's own unless the route reads
 * another user's profile).
 */
export async function resolveCallerScope(input: {
  rawOrgScope: string | null;
  user: { id: string; role: string | null | undefined };
  membershipUserId?: string;
}): Promise<
  { ok: true; scope: Scope } | { ok: false; response: NextResponse }
> {
  const memberships = await readScopeMemberships(
    input.membershipUserId ?? input.user.id,
  );
  const resolution = resolveOrgScope({
    raw: input.rawOrgScope,
    memberships,
    userRole: input.user.role,
    userId: input.user.id,
    allowAllForOwner: true,
  });
  if (resolution.ok) return { ok: true, scope: resolution.scope };
  return {
    ok: false,
    response: NextResponse.json(
      { error: resolution.message, code: resolution.code },
      { status: resolution.status },
    ),
  };
}

/**
 * The `where` fragment that splits a consultation or mentorship list by
 * organisation, through the stamp on its appointment wrapper. An absent
 * `?orgScope=` means personal for every role but ADMIN/STAFF, who oversee all;
 * `mine` and `personal` are the rows with no org stamp (a request with no
 * wrapper yet is personal); an org pins that org, and `all` filters nothing.
 */
export async function bookingListOrgFilter(input: {
  rawOrgScope: string | null;
  user: { id: string; role: string | null | undefined };
}): Promise<
  | {
      ok: true;
      where: {
        OR?: (
          { appointment: null } | { appointment: { organizationId: null } }
        )[];
        appointment?: { organizationId: string };
      };
    }
  | { ok: false; response: NextResponse }
> {
  const { rawOrgScope, user } = input;
  if (
    rawOrgScope === "mine" ||
    rawOrgScope === "personal" ||
    (!rawOrgScope && !isPrivileged(user.role))
  ) {
    return {
      ok: true,
      where: {
        OR: [{ appointment: null }, { appointment: { organizationId: null } }],
      },
    };
  }
  if (!rawOrgScope) return { ok: true, where: {} };

  const resolved = await resolveCallerScope({ rawOrgScope, user });
  if (!resolved.ok) return resolved;
  // `orgMember` pins its org exactly as `org` does, so the pin is read through
  // scopeOrgId, which alone knows which kinds pin.
  const pinnedOrgId = scopeOrgId(resolved.scope);
  return {
    ok: true,
    where: pinnedOrgId ? { appointment: { organizationId: pinnedOrgId } } : {},
  };
}
