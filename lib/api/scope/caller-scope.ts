import { NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { resolveOrgScope, type Scope } from "./parse";

/** The orgs a user may address through `?orgScope=`: their active memberships, with each org's status. */
export function readScopeMemberships(userId: string) {
  return prisma.membership.findMany({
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
