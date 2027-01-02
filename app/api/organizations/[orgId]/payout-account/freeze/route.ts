/**
 * The page the payout-account change email links to. Both need
 * `payouts.account.manage`, held by the owners the email is sent to.
 *
 * GET  /api/organizations/[orgId]/payout-account/freeze — what changed, who
 *      changed it, and the money it would reach.
 * POST the same address — stops payouts. Mint refuses a frozen account and only
 *      an admin lifts the freeze.
 */

import { NextResponse, type NextRequest } from "next/server";
import prisma from "@/lib/prisma";
import { requireOrgAccess } from "@/lib/auth-helpers";
import { isSameOriginJsonRequest } from "@/lib/api/same-origin";
import { readPayoutAccountChange } from "@/lib/data/org-payouts";
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";
import { withAmountCurrency } from "@/lib/payments/settlement-currency";

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ orgId: string }> },
) {
  const { orgId } = await params;
  const access = await requireOrgAccess(orgId, {
    readOnly: true,
    permission: "payouts.account.manage",
  });
  if (access.error) return access.error;
  return NextResponse.json(
    withAmountCurrency({
      organizationName: access.org.name,
      ...(await readPayoutAccountChange(orgId)),
    }),
  );
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ orgId: string }> },
) {
  if (!isSameOriginJsonRequest(req)) {
    return NextResponse.json(
      { error: "Cross-site request refused", code: "CROSS_SITE" },
      { status: 403 },
    );
  }
  const { orgId } = await params;
  const access = await requireOrgAccess(orgId, {
    permission: "payouts.account.manage",
  });
  if (access.error) return access.error;

  const accounts = await prisma.$transaction(async (tx) => {
    const frozen = await tx.organizationPayoutAccount.updateMany({
      where: { organizationId: orgId, payoutsFrozenAt: null },
      data: { payoutsFrozenAt: new Date() },
    });
    if (frozen.count > 0) {
      await tx.orgAuditLog.create({
        data: {
          organizationId: orgId,
          actorOrgMembershipId: access.member.id,
          category: "PAYOUT",
          action: AUDIT_ACTIONS.PAYOUT.PAYOUT_ACCOUNT_UPDATED,
          description: "Payouts frozen from the payout-account change email",
          details: { payoutsFrozen: true },
        },
      });
    }
    return frozen.count;
  });

  return NextResponse.json({ frozen: true, accounts });
}
