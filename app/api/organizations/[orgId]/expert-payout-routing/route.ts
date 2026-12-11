/**
 * GET   /api/organizations/[orgId]/expert-payout-routing
 * PATCH /api/organizations/[orgId]/expert-payout-routing
 *
 * The Org › Payouts "Experts' payout routing" section (#1846). A BILLING_ADMIN
 * holds `payouts.read` but not `members.read`, so it cannot open the member
 * list, yet deciding where an expert is paid is its job. This endpoint gives
 * that section exactly what it needs: each EXPERT member's name and current
 * payout recipient, with no email, status, department or other member data.
 *
 * The change is gated the same way as the member PATCH: only a holder of
 * `payouts.manage` (OWNER, BILLING_ADMIN) may change it, and it writes the
 * same PAYOUT audit row through `auditPayoutRecipientChange`.
 */

import * as Sentry from "@sentry/nextjs";
import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import prisma from "@/lib/prisma";
import { requireOrgAccess } from "@/lib/auth-helpers";
import { hasOrgPermission } from "@/lib/auth/org-permissions";
import { auditPayoutRecipientChange } from "@/lib/api/organizations/membership-transitions";

const PatchBodySchema = z.object({
  orgMembershipId: z.string().min(1),
  payoutRecipient: z.enum(["SELF", "ORGANIZATION"]),
});

import { type MemberStatus, type Prisma } from "@prisma/client";
import { requireFreshSession } from "@/lib/auth/step-up";

// Removed and erased memberships keep their rows for historical attribution
// but are never paid again, so they have no routing to show or change.
const ROUTABLE_EXPERT = {
  persona: "EXPERT" as const,
  status: { notIn: ["REMOVED", "ERASED"] as MemberStatus[] },
} satisfies Prisma.OrgMembershipWhereInput;

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ orgId: string }> },
) {
  const { orgId } = await params;
  const access = await requireOrgAccess(orgId, {
    readOnly: true,
    permission: "payouts.read",
  });
  if (access.error) return access.error;

  const rows = await prisma.orgMembership.findMany({
    where: { organizationId: orgId, ...ROUTABLE_EXPERT },
    select: {
      id: true,
      payoutRecipient: true,
      user: { select: { name: true } },
    },
    orderBy: { user: { name: "asc" } },
  });

  return NextResponse.json({
    data: rows.map((r) => ({
      orgMembershipId: r.id,
      name: r.user.name,
      payoutRecipient: r.payoutRecipient,
    })),
  });
}

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ orgId: string }> },
) {
  const { orgId } = await params;
  const access = await requireOrgAccess(orgId, { requireActive: true });
  if (access.error) return access.error;
  const stale = requireFreshSession(access.session);
  if (stale) return stale;

  // #1851 decision 5 — where an expert is paid is a finance decision, so the
  // refusal matches the member PATCH's, code included.
  if (!hasOrgPermission(access.member, "members.payoutRecipient.change")) {
    return NextResponse.json(
      {
        error:
          "Only an Owner or Billing admin can change where an expert is paid.",
        code: "PAYOUT_RECIPIENT_REQUIRES_FINANCE",
      },
      { status: 403 },
    );
  }

  const parsed = PatchBodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    // The panel only ever sends a known membership and one of two values, so
    // a bad body is not a user error worth describing field by field.
    return NextResponse.json({ error: "Invalid body" }, { status: 400 });
  }
  const { orgMembershipId, payoutRecipient } = parsed.data;

  try {
    const outcome = await prisma.$transaction(async (tx) => {
      const current = await tx.orgMembership.findFirst({
        where: {
          id: orgMembershipId,
          organizationId: orgId,
          persona: "EXPERT",
        },
        select: { id: true, status: true, payoutRecipient: true },
      });
      if (!current) return "NOT_FOUND" as const;
      if (current.status === "REMOVED" || current.status === "ERASED") {
        return "TOMBSTONE" as const;
      }
      if (current.payoutRecipient === payoutRecipient) return "UNCHANGED";

      // CAS on the value read above: a concurrent change or role move
      // matches zero rows and answers 409, so the audit row never records a
      // "from" value that was not the one replaced.
      const { count } = await tx.orgMembership.updateMany({
        where: {
          id: current.id,
          payoutRecipient: current.payoutRecipient,
          ...ROUTABLE_EXPERT,
        },
        data: { payoutRecipient },
      });
      if (count === 0) return "CONFLICT";

      await auditPayoutRecipientChange(tx, {
        organizationId: orgId,
        actorOrgMembershipId: access.member.id,
        targetOrgMembershipId: current.id,
        from: current.payoutRecipient,
        to: payoutRecipient,
        viaRoleChange: false,
      });
      return "CHANGED";
    });

    if (outcome === "NOT_FOUND") {
      return NextResponse.json({ error: "Expert not found" }, { status: 404 });
    }
    if (outcome === "TOMBSTONE") {
      return NextResponse.json(
        {
          error:
            "This member was removed. Send them a new invitation to bring them back.",
          code: "REMOVED_REQUIRES_REINVITE",
        },
        { status: 409 },
      );
    }
    if (outcome === "CONFLICT") {
      return NextResponse.json(
        {
          error:
            "This expert's payout routing just changed. Reload and try again.",
        },
        { status: 409 },
      );
    }
    return NextResponse.json({ data: { orgMembershipId, payoutRecipient } });
  } catch (err) {
    Sentry.captureException(err, { tags: { subsystem: "organizations" } });
    throw err;
  }
}
