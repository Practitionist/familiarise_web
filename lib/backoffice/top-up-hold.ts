/**
 * Releases one held top-up's OPERATOR hold, and only that hold: another
 * top-up's hold on the same earnings stays. Refused until the top-up is paid,
 * while another top-up on the payment is still unpaid, and while a refund or a
 * dispute on the payment is still open. What a released seat's figure already
 * includes of a top-up is settled inside it, in the seat's transaction; a
 * top-up recorded before a lost dispute's figure comes off by that figure.
 */

import { RefundStatus } from "@prisma/client";

import type { Tx } from "@/lib/prisma";
import {
  recordSystemEvent,
  recordSystemEventsTx,
} from "@/lib/enterprise/system-events";
import { INCIDENT_REFUND_KEY_PREFIX } from "@/lib/booking/incident-keys";
import { DISPUTE_INACTIVE_FOR_GATING } from "@/lib/payments/dispute-status";
import { releasePaymentHolds } from "@/lib/payments/payouts/payment-hold";
import {
  OWED_ALREADY_HELD_PREFIX,
  topUpDoorKey,
} from "@/lib/payments/operations/top-up-record";
import { rupees } from "@/lib/payments/operations/owed-refund-failure";
import { OpsRefusal } from "./ops-refusal-error";
import {
  TOP_UP_NETTED_PREFIX,
  TOP_UP_SETTLED_PREFIX,
} from "@/lib/payments/operations/top-up-attribution";
import { topUpStatuses } from "./needs-human";

/** A released seat whose share or person's row counts some of its payment's held top-ups. */
export type SettlingSeat = {
  paymentId: string;
  cause: string;
  /** What the seat's figure includes of each held top-up, in the order given. */
  includes: (held: readonly HeldTopUp[]) => number[];
};

/** A held top-up as a seat's figure reads it: the key of the refund it was held for, and what it still owes. */
export type HeldTopUp = { doorKey: string; unpaidPaise: number };

/**
 * In the transaction that sizes released seats: the part of every held top-up
 * on a seat's payment that the seat's own figure `includes` is settled inside
 * it, once, so it offers no refund of its own; the rest stays owed under the
 * top-up, with its hold. A hold is released only wherever its release door
 * would release it. The decision reads the obligation itself, never the
 * balance, which reads as nothing while a lost dispute's figure is awaited. A
 * fixed number of reads, whatever the number of seats.
 */
export async function settleTopUpsIntoSeatSharesTx(
  tx: Tx,
  seats: readonly SettlingSeat[],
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
  const events: Parameters<typeof recordSystemEventsTx>[1][number][] = [];
  const settled: string[] = [];
  for (const { paymentId, cause, includes } of seats) {
    const held = statuses.flatMap((s) => {
      const doorKey = topUpDoorKey(s.ref, paymentId);
      return doorKey !== null && s.unpaid > 0
        ? [{ ref: s.ref, doorKey, unpaidPaise: s.unpaid }]
        : [];
    });
    if (held.length === 0) continue;
    const included = includes(held);
    for (const [i, { ref, doorKey, unpaidPaise }] of held.entries()) {
      const settledPaise = included[i];
      if (settledPaise <= 0) continue;
      const leftPaise = unpaidPaise - settledPaise;
      events.push({
        category: "PAYMENT",
        severity: "INFO",
        message: `${rupees(settledPaise)} of the ${rupees(unpaidPaise)} held for ${doorKey} on payment ${paymentId} is inside the seat's refund (${cause}), so it is not refunded again; ${rupees(leftPaise)} is left to refund on its own`,
        context: { paymentId, ref, settledPaise, leftPaise, cause },
        correlationId: `${TOP_UP_SETTLED_PREFIX}${ref}`,
      });
      settled.push(ref);
    }
  }
  if (events.length === 0) return;
  await recordSystemEventsTx(tx, events);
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
  await releasePaymentHolds(tx, free.map(paymentOf), free, null);
}

/**
 * In the transaction that settles a dispute: a top-up settled inside a seat's figure while the dispute was open
 * could not have its hold released then, so it is tried once more now.
 */
export async function releaseTopUpHoldsAfterDisputeTx(
  tx: Tx,
  paymentId: string,
): Promise<void> {
  const settlements = await tx.systemEvent.findMany({
    where: {
      category: "PAYMENT",
      correlationId: {
        startsWith: `${TOP_UP_SETTLED_PREFIX}${OWED_ALREADY_HELD_PREFIX}${paymentId}:`,
      },
    },
    distinct: ["correlationId"],
    select: { correlationId: true },
  });
  await releaseSettledTopUpHoldsTx(
    tx,
    settlements.flatMap(
      (e) => e.correlationId?.slice(TOP_UP_SETTLED_PREFIX.length) ?? [],
    ),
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
  const released = await releasePaymentHolds(
    tx,
    [paymentId],
    [correlationId],
    actorUserId,
  );
  if (released.length === 0) {
    throw new OpsRefusal(
      "HOLD_ALREADY_RELEASED",
      "This top-up's hold is already released.",
    );
  }
  return { paymentId, released: released.length };
}
