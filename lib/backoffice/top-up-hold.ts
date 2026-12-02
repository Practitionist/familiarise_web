/**
 * Releases one held top-up's OPERATOR hold, and only that hold: another
 * top-up's hold on the same earnings stays. Refused until the top-up is paid,
 * while another top-up on the payment is still unpaid, and while a refund or a
 * dispute on the payment is still open. A top-up a released seat's share
 * already counts is settled inside that share, in the share's transaction.
 */

import {
  EarningsHoldReason,
  EarningStatus,
  RefundStatus,
} from "@prisma/client";

import type { Tx } from "@/lib/prisma";
import { recordSystemEvent } from "@/lib/enterprise/system-events";
import { DISPUTE_INACTIVE_FOR_GATING } from "@/lib/payments/dispute-status";
import {
  OWED_ALREADY_HELD_PREFIX,
  releaseEarningsHolds,
} from "@/lib/payments/payouts/earnings-holds";
import { rupees } from "@/lib/payments/operations/owed-refund-failure";
import { OpsRefusal } from "./ops-refusal-error";
import { TOP_UP_SETTLED_PREFIX, topUpStatuses } from "./needs-human";

/**
 * In the transaction that records a released seat's share: every held top-up
 * on the payment whose door key `counts` (a unit the share already includes)
 * is settled inside the share, once, so it offers no refund of its own; its
 * hold is then released wherever its release door would release it.
 */
export async function settleTopUpsIntoSeatShareTx(
  tx: Tx,
  paymentId: string,
  args: { counts: (doorKey: string) => boolean; cause: string },
): Promise<void> {
  const prefix = `${OWED_ALREADY_HELD_PREFIX}${paymentId}:`;
  const settled: string[] = [];
  for (const s of (await topUpStatuses(tx, [paymentId])).values()) {
    const doorKey = s.ref.slice(prefix.length);
    if (s.owed <= 0 || !args.counts(doorKey)) continue;
    await recordSystemEvent({
      db: tx,
      strict: true,
      category: "PAYMENT",
      severity: "INFO",
      message: `The ${rupees(s.owed)} held for ${doorKey} on payment ${paymentId} is inside the seat's refund (${args.cause}), so it is not refunded again`,
      context: {
        paymentId,
        ref: s.ref,
        settledPaise: s.owed,
        cause: args.cause,
      },
      correlationId: `${TOP_UP_SETTLED_PREFIX}${s.ref}`,
    });
    settled.push(s.ref);
  }
  for (const ref of settled) {
    try {
      await releaseTopUpHold(tx, ref, null);
    } catch (err) {
      // Refused as its door would refuse it: the row stays listed until an operator releases it.
      if (!(err instanceof OpsRefusal)) throw err;
    }
  }
}

export async function releaseTopUpHold(
  tx: Tx,
  correlationId: string,
  actorUserId: string | null,
): Promise<{ paymentId: string; released: number }> {
  const paymentId = correlationId.startsWith(OWED_ALREADY_HELD_PREFIX)
    ? correlationId.slice(OWED_ALREADY_HELD_PREFIX.length).split(":")[0]
    : "";
  const status = paymentId
    ? (await topUpStatuses(tx, [paymentId])).get(correlationId)
    : undefined;
  if (!status) {
    throw new OpsRefusal("TOP_UP_NOT_FOUND", "This top-up was not found.", 404);
  }
  if (status.owed > 0) {
    throw new OpsRefusal(
      "TOP_UP_UNPAID",
      "This top-up is still owed to the buyer. Refund it first; its hold stays until then.",
    );
  }
  if (status.otherUnpaid) {
    throw new OpsRefusal(
      "OTHER_TOP_UP_UNPAID",
      "Another top-up on this payment is still owed. Release the holds once it is paid.",
    );
  }
  const open = await tx.payment.findUnique({
    where: { id: paymentId },
    select: {
      refunds: {
        where: { status: RefundStatus.PENDING, deletedAt: null },
        select: { id: true },
      },
      disputes: {
        where: { status: { notIn: DISPUTE_INACTIVE_FOR_GATING } },
        select: { id: true },
      },
    },
  });
  if ((open?.refunds.length ?? 0) + (open?.disputes.length ?? 0) > 0) {
    throw new OpsRefusal(
      "EARNING_HAS_OPEN_CLAIM",
      "This payment has a refund or dispute still open — release once it settles.",
    );
  }
  const where = { paymentId, status: EarningStatus.HELD };
  const consultant = await tx.consultantEarnings.findMany({
    where,
    select: { id: true },
  });
  const org = await tx.organizationEarnings.findMany({
    where,
    select: { id: true },
  });
  const match = {
    reasons: [EarningsHoldReason.OPERATOR],
    sourceRef: correlationId,
  };
  const opts = { releasedById: actorUserId };
  const released = [
    ...(
      await releaseEarningsHolds(
        tx,
        "consultant",
        consultant.map((r) => r.id),
        match,
        opts,
      )
    ).released,
    ...(
      await releaseEarningsHolds(
        tx,
        "org",
        org.map((r) => r.id),
        match,
        opts,
      )
    ).released,
  ];
  if (released.length === 0) {
    throw new OpsRefusal(
      "HOLD_ALREADY_RELEASED",
      "This top-up's hold is already released.",
    );
  }
  return { paymentId, released: released.length };
}
