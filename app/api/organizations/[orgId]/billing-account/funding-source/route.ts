/**
 * GET /api/organizations/[orgId]/billing-account/funding-source
 *
 * How the organisation pays now, and for each other way it may choose itself,
 * what is still open. Monthly invoice is left out: only Familiarise switches it
 * on. The switch is `PATCH …/billing-account`, which decides again under a lock.
 */

import { NextResponse, type NextRequest } from "next/server";

import { requireOrgAccess } from "@/lib/auth-helpers";
import {
  joiningBlockers,
  leavingBlockers,
} from "@/lib/enterprise/funding-switch";
import { SELF_SERVICE_FUNDING_SOURCES } from "@/lib/labels/org-labels";
import prisma from "@/lib/prisma";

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

  const leaving = await leavingBlockers(prisma, account);
  const options = [];
  for (const to of SELF_SERVICE_FUNDING_SOURCES) {
    if (to === account.fundingSource) continue;
    options.push({
      to,
      blockers: [...leaving, ...(await joiningBlockers(prisma, account, to))],
    });
  }
  return NextResponse.json({ fundingSource: account.fundingSource, options });
}
