/**
 * Releases one held top-up's OPERATOR hold, and only that hold: another
 * top-up's hold on the same earnings stays. Refused until the top-up is paid,
 * while another top-up on the payment is still unpaid, and while a refund or a
 * dispute on the payment is still open. A top-up a released seat's share
 * already counts is settled inside that share, in the share's transaction; a
 * top-up recorded before a lost dispute's figure comes off by that figure.
 */

import {
  EarningsHoldReason,
  EarningStatus,
  RefundStatus,
} from "@prisma/client";

import type { Tx } from "@/lib/prisma";
import { recordSystemEvent } from "@/lib/enterprise/system-events";
import { INCIDENT_REFUND_KEY_PREFIX } from "@/lib/booking/incident-keys";
import { DISPUTE_INACTIVE_FOR_GATING } from "@/lib/payments/dispute-status";
import { releaseEarningsHolds } from "@/lib/payments/payouts/earnings-holds";
import { OWED_ALREADY_HELD_PREFIX } from "@/lib/payments/operations/top-up-record";
import { rupees } from "@/lib/payments/operations/owed-refund-failure";
import { OpsRefusal } from "./ops-refusal-error";
import {
  TOP_UP_NETTED_PREFIX,
  TOP_UP_SETTLED_PREFIX,
} from "@/lib/payments/operations/top-up-attribution";
import { topUpStatuses } from "./needs-human";

export async function settleTopUpsIntoSeatShareTx(
  tx: Tx,
  paymentId: string,
  args: { counts: (doorKey: string) => boolean; cause: string },
): Promise<void> {
  await settleTopUpsIntoSeatSharesTx(
    tx,
    [{ paymentId, cause: args.cause }],
    (doorKey) => args.counts(doorKey),
  );
}

/**
 * In the transaction that records released seats' shares: every held top-up
 * on a seat's payment whose door key `counts` (a unit the share already
 * includes) is settled inside the share, once, so it offers no refund of its
 * own; its hold is then released wherever its release door would release it.
 * The decision reads the obligation itself, never the balance, which reads as
 * nothing while a lost dispute's figure is awaited. A fixed number of reads,
 * whatever the number of seats.
 */
export async function settleTopUpsIntoSeatSharesTx(
  tx: Tx,
  seats: readonly { paymentId: string; cause: string }[],
  counts: (doorKey: string, paymentId: string) => boolean,
): Promise<void> {
  if (seats.length === 0) return;
  const statuses = [
    ...(
      await topUpStatuses(
        tx,
        seats.map((s) => s.paymentId),
      )
    ).values(),
  ];
  const settled: string[] = [];
  for (const { paymentId, cause } of seats) {
    const prefix = `${OWED_ALREADY_HELD_PREFIX}${paymentId}:`;
    for (const s of statuses) {
      if (!s.ref.startsWith(prefix)) continue;
      const doorKey = s.ref.slice(prefix.length);
      if (s.unpaid <= 0 || !counts(doorKey, paymentId)) continue;
      await recordSystemEvent({
        db: tx,
        strict: true,
        category: "PAYMENT",
        severity: "INFO",
        message: `The ${rupees(s.unpaid)} held for ${doorKey} on payment ${paymentId} is inside the seat's refund (${cause}), so it is not refunded again`,
        context: {
          paymentId,
          ref: s.ref,
          settledPaise: s.unpaid,
          cause,
        },
        correlationId: `${TOP_UP_SETTLED_PREFIX}${s.ref}`,
      });
      settled.push(s.ref);
    }
  }
  await releaseSettledTopUpHoldsTx(tx, settled);
}

/**
 * Releases the holds of the settled top-ups `refs` that {@link releaseTopUpHold}
 * would release, in a fixed number of statements whatever their count; one its
 * door would refuse stays held and listed until an operator releases it.
 */
async function releaseSettledTopUpHoldsTx(
  tx: Tx,
  refs: readonly string[],
): Promise<void> {
  if (refs.length === 0) return;
  const paymentOf = (ref: string) =>
    ref.slice(OWED_ALREADY_HELD_PREFIX.length).split(":")[0];
  const statuses = await topUpStatuses(tx, [...new Set(refs.map(paymentOf))]);
  const ready = refs.filter((ref) => {
    const status = statuses.get(ref);
    return !!status && topUpReleaseRefusal(status) === null;
  });
  if (ready.length === 0) return;
  const paymentIds = [...new Set(ready.map(paymentOf))];
  const pending = await tx.refund.findMany({
    where: {
      paymentId: { in: paymentIds },
      status: RefundStatus.PENDING,
      deletedAt: null,
    },
    select: { paymentId: true },
  });
  const disputed = await tx.dispute.findMany({
    where: {
      paymentId: { in: paymentIds },
      status: { notIn: DISPUTE_INACTIVE_FOR_GATING },
    },
    select: { paymentId: true },
  });
  const claimed = new Set([...pending, ...disputed].map((r) => r.paymentId));
  const free = ready.filter((ref) => !claimed.has(paymentOf(ref)));
  if (free.length === 0) return;
  const where = {
    paymentId: { in: [...new Set(free.map(paymentOf))] },
    status: EarningStatus.HELD,
  };
  const consultant = await tx.consultantEarnings.findMany({
    where,
    select: { id: true },
  });
  const org = await tx.organizationEarnings.findMany({
    where,
    select: { id: true },
  });
  // A top-up's hold sits only on its own payment's earnings, so one match over every ref releases each where its door would.
  const match = { reasons: [EarningsHoldReason.OPERATOR], sourceRefs: free };
  await releaseEarningsHolds(
    tx,
    "consultant",
    consultant.map((r) => r.id),
    match,
    { releasedById: null },
  );
  await releaseEarningsHolds(
    tx,
    "org",
    org.map((r) => r.id),
    match,
    { releasedById: null },
  );
}

/** Why a top-up's hold may not be released yet, from its status alone; null when it may. */
function topUpReleaseRefusal(status: {
  awaitsFigure: boolean;
  owed: number;
  otherUnpaid: boolean;
}): OpsRefusal | null {
  if (status.awaitsFigure) {
    return new OpsRefusal(
      "TOP_UP_UNPAID",
      "This top-up waits for the amount the bank took on a dispute. Its hold stays until that figure is recorded and the top-up is paid.",
    );
  }
  if (status.owed > 0) {
    return new OpsRefusal(
      "TOP_UP_UNPAID",
      "This top-up is still owed to the buyer. Refund it first; its hold stays until then.",
    );
  }
  if (status.otherUnpaid) {
    return new OpsRefusal(
      "OTHER_TOP_UP_UNPAID",
      "Another top-up on this payment is still owed. Release the holds once it is paid.",
    );
  }
  return null;
}

/**
 * In the transaction that records a lost dispute's figure, for a seat another
 * door already released: what the bank returned and no owed marker absorbed
 * comes off the payment's held top-ups, oldest first, once per dispute. Every
 * one was sized before this figure, so the learner ends with the share and no
 * more, whether it was recorded while the dispute was open or awaiting its
 * figure. An incident's refund stays whole.
 */
export async function netHeldTopUpsOfDisputeReturnTx(
  tx: Tx,
  paymentId: string,
  args: { disputeRowId: string; returnedPaise: number },
): Promise<void> {
  let left = args.returnedPaise;
  if (left <= 0) return;
  const prefix = `${OWED_ALREADY_HELD_PREFIX}${paymentId}:`;
  const oldestFirst = [...(await topUpStatuses(tx, [paymentId])).values()].sort(
    (a, b) => a.createdAt.getTime() - b.createdAt.getTime(),
  );
  for (const s of oldestFirst) {
    if (left <= 0) break;
    const doorKey = s.ref.slice(prefix.length);
    if (s.unpaid <= 0 || doorKey.startsWith(INCIDENT_REFUND_KEY_PREFIX)) {
      continue;
    }
    const nettedPaise = Math.min(left, s.unpaid);
    await recordSystemEvent({
      db: tx,
      strict: true,
      category: "PAYMENT",
      severity: "INFO",
      message: `The bank returned ${rupees(nettedPaise)} of the ${rupees(s.unpaid)} held for ${doorKey} on payment ${paymentId} through a dispute, so ${rupees(s.unpaid - nettedPaise)} of it is left to refund`,
      context: {
        paymentId,
        ref: s.ref,
        nettedPaise,
        disputeRowId: args.disputeRowId,
      },
      correlationId: `${TOP_UP_NETTED_PREFIX}${s.ref}:${args.disputeRowId}`,
    });
    left -= nettedPaise;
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
  const refusal = topUpReleaseRefusal(status);
  if (refusal) throw refusal;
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
