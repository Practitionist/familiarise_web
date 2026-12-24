/**
 * GET /api/organizations/[orgId]/members/[memberId]/obligations
 *
 * What would stop this member's removal, from the reads the removal guard
 * refuses on: short counts an OWNER may force past, and the bookings an expert
 * still hosts here, which nobody may. Gated like DELETE.
 */

import { NextResponse, type NextRequest } from "next/server";
import prisma from "@/lib/prisma";
import { requireOrgAccess } from "@/lib/auth-helpers";
import {
  MembershipGuardError,
  assertActorMayManage,
  countRemovalObligations,
} from "@/lib/enterprise/membership-guards";
import { readHostedSessions } from "@/lib/enterprise/hosted-sessions";
import { describeRemovalObligations } from "@/lib/enterprise/removal-obligations";

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ orgId: string; memberId: string }> },
) {
  const { orgId, memberId } = await params;
  const access = await requireOrgAccess(orgId, {
    readOnly: true,
    permission: "members.manage",
  });
  if (access.error) return access.error;

  const membership = await prisma.orgMembership.findFirst({
    where: { id: memberId, organizationId: orgId },
    select: {
      id: true,
      organizationId: true,
      userId: true,
      role: true,
      persona: true,
      status: true,
      expertProfileId: true,
    },
  });
  if (!membership) {
    return NextResponse.json({ error: "Member not found" }, { status: 404 });
  }
  if (membership.id === access.member.id) {
    return NextResponse.json(
      { error: "You cannot remove yourself.", code: "SELF_CHANGE" },
      { status: 403 },
    );
  }
  try {
    assertActorMayManage(
      {
        kind: "member",
        orgMembershipId: access.member.id,
        role: access.member.role,
      },
      membership.role,
    );
  } catch (err) {
    if (!(err instanceof MembershipGuardError)) throw err;
    return NextResponse.json(
      { error: err.message, code: err.code },
      { status: err.httpStatus },
    );
  }

  const now = new Date();
  const counts = await countRemovalObligations(prisma, membership, now);
  const sessions = membership.expertProfileId
    ? await readHostedSessions(
        prisma,
        { organizationId: orgId, expertProfileId: membership.expertProfileId },
        now,
      )
    : [];
  return NextResponse.json({
    items: describeRemovalObligations(counts),
    sessions,
  });
}
