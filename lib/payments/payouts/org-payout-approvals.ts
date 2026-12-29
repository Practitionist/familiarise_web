import type { Tx } from "@/lib/prisma";
import { sumPaise } from "@/lib/payments/utils/money";

import { ORG_PAYOUT_PLATFORM_APPROVAL_WINDOW_MS } from "./payout-requirements";

/**
 * One organisation's payout approvals take turns, so each counts the ones before it. Only an
 * approval takes this lock, and before any row lock, so it cannot deadlock with another payout door.
 */
export async function lockOrgPayoutApprovals(
  tx: Pick<Tx, "$executeRaw">,
  organizationId: string,
): Promise<void> {
  const lockKey = `org-payout-approval:${organizationId}`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 42))`;
}

/** What the organisation's other payouts already count towards the platform's approval limit, in paise. */
export async function recentOrgPayoutPaise(
  db: Pick<Tx, "organizationPayout">,
  payout: { id: string; organizationId: string },
): Promise<number> {
  const since = new Date(Date.now() - ORG_PAYOUT_PLATFORM_APPROVAL_WINDOW_MS);
  const { _sum } = await db.organizationPayout.aggregate({
    where: {
      organizationId: payout.organizationId,
      id: { not: payout.id },
      // Approved money that has not arrived counts at any age, since it is still to leave; paid money counts from `processedAt`.
      OR: [
        { status: { in: ["APPROVED", "PROCESSING"] } },
        { status: "PENDING", platformApprovalRequiredAt: { not: null } },
        { status: "COMPLETED", processedAt: { gte: since } },
      ],
    },
    _sum: { amountPaise: true },
  });
  return sumPaise(_sum.amountPaise);
}
