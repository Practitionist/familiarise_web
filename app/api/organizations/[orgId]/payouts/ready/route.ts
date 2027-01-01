/**
 * GET /api/organizations/[orgId]/payouts/ready — what a payout prepared now
 * would gather, and what would refuse it. Same grant as the payouts list.
 */
import { NextResponse, type NextRequest } from "next/server";

import { requireOrgAccess } from "@/lib/auth-helpers";
import { readPayoutReadiness } from "@/lib/data/org-payouts";
import { withAmountCurrency } from "@/lib/payments/settlement-currency";

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ orgId: string }> },
) {
  const { orgId } = await params;
  const access = await requireOrgAccess(orgId, {
    readOnly: true,
    permission: "payouts.read",
    canHost: true,
  });
  if (access.error) return access.error;
  return NextResponse.json(
    withAmountCurrency(await readPayoutReadiness(orgId)),
  );
}
