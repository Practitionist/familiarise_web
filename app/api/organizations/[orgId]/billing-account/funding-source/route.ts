/**
 * GET /api/organizations/[orgId]/billing-account/funding-source
 *
 * How the organisation pays now, and for each other way the page offers, what is
 * still open. Monthly invoice and a licence are left out because only Familiarise
 * switches them on.
 * The switch is `PATCH …/billing-account`, which decides again under a lock.
 */

import { NextResponse, type NextRequest } from "next/server";

import { requireOrgAccess } from "@/lib/auth-helpers";
import { leavingBlockers } from "@/lib/enterprise/funding-switch";
import prisma from "@/lib/prisma";
import { withAmountCurrency } from "@/lib/payments/settlement-currency";

const OFFERED = ["PERSONAL", "WALLET"] as const;

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ orgId: string }> },
) {
  const { orgId } = await params;
  const access = await requireOrgAccess(orgId, {
    readOnly: true,
    permission: "billing.fundingSource.switch",
    canSponsor: true,
  });
  if (access.error) return access.error;

  const account = await prisma.billingAccount.findUnique({
    where: { ownerOrgId: orgId },
    select: {
      id: true,
      ownerOrgId: true,
      fundingSource: true,
      walletBalancePaise: true,
    },
  });
  if (!account) {
    return NextResponse.json(
      { error: "This organisation doesn’t pay for its members yet." },
      { status: 404 },
    );
  }

  const blockers = await leavingBlockers(prisma, account);
  return NextResponse.json(
    withAmountCurrency({
      fundingSource: account.fundingSource,
      options: OFFERED.filter((to) => to !== account.fundingSource).map(
        (to) => ({
          to,
          blockers,
        }),
      ),
    }),
  );
}
