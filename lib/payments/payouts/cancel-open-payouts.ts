import { EarningStatus } from "@prisma/client";

import { recordSystemEventSafe } from "@/lib/enterprise/system-events";
import type { Tx } from "@/lib/prisma";
import { releaseClawbackRecovery } from "./clawback-recovery";

const OPEN_PAYOUT_STATUSES = ["PENDING", "APPROVED"] as const;

/** An open payout nothing was ever sent for: never claimed, no gateway payout bound. */
const NEVER_SENT = { retryCount: 0 } as const;

/**
 * Cancels every PENDING or APPROVED payout that batched one of the payment's
 * earnings, so a hold can freeze them. Only a payout this CAS cancelled hands
 * its earnings back to READY. A PROCESSING payout is left untouched, and so is
 * an open one that was claimed before or carries a gateway id: it may have
 * reached the gateway, so it keeps its earnings and is reported.
 */
export async function cancelOpenPayoutsForPayment(
  tx: Tx,
  paymentId: string,
  failureReason: string,
): Promise<{ consultant: string[]; org: string[] }> {
  return cancelOpenPayoutsForPayments(tx, [paymentId], failureReason);
}

/** The same cancel over many payments in one pass, for a door that gates a whole roster. */
export async function cancelOpenPayoutsForPayments(
  tx: Tx,
  paymentIds: readonly string[],
  failureReason: string,
): Promise<{ consultant: string[]; org: string[] }> {
  if (paymentIds.length === 0) return { consultant: [], org: [] };
  const ofPayments = { paymentId: { in: [...paymentIds] } };
  const consultantPayoutIds = [
    ...new Set(
      (
        await tx.consultantEarnings.findMany({
          where: {
            ...ofPayments,
            status: EarningStatus.BATCHED,
            payout: { status: { in: [...OPEN_PAYOUT_STATUSES] } },
          },
          select: { payoutId: true },
        })
      )
        .map((r) => r.payoutId)
        .filter((id): id is string => Boolean(id)),
    ),
  ];
  const consultant: string[] = [];
  for (const id of consultantPayoutIds) {
    const { count } = await tx.consultantPayout.updateMany({
      where: {
        id,
        status: { in: [...OPEN_PAYOUT_STATUSES] },
        ...NEVER_SENT,
        providerPayoutId: null,
      },
      data: { status: "CANCELLED", failureReason },
    });
    if (count === 1) consultant.push(id);
  }
  if (consultant.length > 0) {
    await tx.consultantEarnings.updateMany({
      where: { payoutId: { in: consultant }, status: EarningStatus.BATCHED },
      data: { status: EarningStatus.READY, payoutId: null },
    });
    for (const id of consultant) await releaseClawbackRecovery(tx, id);
  }

  const orgPayoutIds = [
    ...new Set(
      (
        await tx.organizationEarnings.findMany({
          where: {
            ...ofPayments,
            status: EarningStatus.BATCHED,
            orgPayout: { status: { in: [...OPEN_PAYOUT_STATUSES] } },
          },
          select: { orgPayoutId: true },
        })
      )
        .map((r) => r.orgPayoutId)
        .filter((id): id is string => Boolean(id)),
    ),
  ];
  const org: string[] = [];
  for (const id of orgPayoutIds) {
    const { count } = await tx.organizationPayout.updateMany({
      where: {
        id,
        status: { in: [...OPEN_PAYOUT_STATUSES] },
        ...NEVER_SENT,
        gatewayPayoutId: null,
      },
      data: { status: "CANCELLED", failureReason },
    });
    if (count === 1) org.push(id);
  }
  if (org.length > 0) {
    await tx.organizationEarnings.updateMany({
      where: { orgPayoutId: { in: org }, status: EarningStatus.BATCHED },
      data: { status: EarningStatus.READY, orgPayoutId: null },
    });
    for (const id of org) await releaseClawbackRecovery(tx, id);
  }

  // A payout the cancel missed and that is still open was claimed before or is bound to a gateway payout: one event names them all.
  const consultantMissed = consultantPayoutIds.filter(
    (id) => !consultant.includes(id),
  );
  const consultantLeft =
    consultantMissed.length > 0
      ? await tx.consultantPayout.findMany({
          where: {
            id: { in: consultantMissed },
            status: { in: [...OPEN_PAYOUT_STATUSES] },
          },
          select: { id: true },
        })
      : [];
  const orgMissed = orgPayoutIds.filter((id) => !org.includes(id));
  const orgLeft =
    orgMissed.length > 0
      ? await tx.organizationPayout.findMany({
          where: {
            id: { in: orgMissed },
            status: { in: [...OPEN_PAYOUT_STATUSES] },
          },
          select: { id: true },
        })
      : [];
  if (consultantLeft.length + orgLeft.length > 0) {
    await recordSystemEventSafe({
      db: tx,
      category: "PAYOUT",
      severity: "ERROR",
      message:
        "OPEN_PAYOUT_NOT_CANCELLED_MAY_BE_IN_FLIGHT: an open payout that was claimed before or carries a gateway id was left with its earnings; its payment now holds money back",
      context: {
        paymentIds: [...paymentIds],
        consultantPayoutIds: consultantLeft.map((p) => p.id),
        orgPayoutIds: orgLeft.map((p) => p.id),
        cancelReason: failureReason,
      },
    });
  }
  return { consultant, org };
}
