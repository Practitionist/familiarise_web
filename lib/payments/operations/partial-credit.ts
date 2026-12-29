/**
 * A class or webinar seat paid in referral credit whose return a person sizes:
 * the credits rail restores whole or not at all. Each item holds the seat's
 * earnings until a credit return, or "No credit owed", answers every item.
 */
import { z } from "zod";

import type { PrismaLike, Tx } from "@/lib/prisma";
import { recordSystemEvent } from "@/lib/enterprise/system-events";
import {
  holdForPersonsAnswer,
  lockPaymentsTx,
  releasePaymentHolds,
} from "@/lib/payments/payouts/payment-hold";
import { isPartialCreditReturn } from "@/lib/payments/utils/refund-balance";
import { creditStillUsedPaise } from "./credit-plan-return";
import {
  PARTIAL_CREDIT_CLOSED_PREFIX,
  ENDED_PLAN_STATUSES,
  PARTIAL_CREDIT_PREFIX,
} from "./refund-purpose";

const partialCreditKey = (paymentId: string) =>
  `${PARTIAL_CREDIT_PREFIX}${paymentId}`;

/** The one operator item for a credit seat a person returns in part, written in the caller's commit with the hold it keeps. */
export async function recordPartialCreditTx(
  tx: Tx,
  context: {
    paymentId: string;
    /** Why the seat was queued. */
    cause: string;
    delivered?: number;
    appointmentId?: string;
    eventId?: string;
    kind?: "class" | "webinar";
    /** An operator already returned part of the credit. */
    partlyReturned?: boolean;
    /** The missed session the settle sweep queued it for. */
    occurrenceId?: string;
  },
): Promise<void> {
  await lockPaymentsTx(tx, [context.paymentId]);
  await recordSystemEvent({
    db: tx,
    strict: true,
    category: "BOOKING",
    severity: "WARN",
    message: `Credit seat ${context.paymentId} needs a partial credit return`,
    context,
    correlationId: partialCreditKey(context.paymentId),
  });
  await holdForCreditReturnTx(tx, context.paymentId);
}

/** Holds the earnings of a seat queued for a person's credit return; with no credit still used the item is already answered. */
export async function holdForCreditReturnTx(
  tx: Tx,
  paymentId: string,
): Promise<void> {
  if ((await creditStillUsedPaise(tx, paymentId)) <= 0) return;
  await holdForPersonsAnswer(tx, [
    {
      paymentId,
      sourceRef: partialCreditKey(paymentId),
      note: "A credit return on this payment is left to a person. Answer it in Refunds → Needs human; the hold ends with the answer.",
    },
  ]);
}

/** Takes back the still open items queued for one session of the booking, whose verdict no longer leaves it to a person. */
export async function withdrawCreditItemsTx(
  tx: Tx,
  appointmentId: string,
  occurrenceId: string,
): Promise<void> {
  const payments = await tx.payment.findMany({
    where: { appointmentId, paymentStatus: "SUCCEEDED", amountPaise: 0 },
    select: { id: true },
  });
  for (const { id } of payments) {
    const items = await tx.systemEvent.findMany({
      where: { correlationId: partialCreditKey(id) },
      select: { id: true, createdAt: true, context: true },
    });
    const open = await openCreditItems(
      tx,
      items.map((i) => ({ ...i, paymentId: id })),
    );
    const own = open.filter(
      (i) =>
        queuedForSession.safeParse(i.context).data?.occurrenceId ===
        occurrenceId,
    );
    if (own.length === 0) continue;
    await tx.systemEvent.deleteMany({
      where: { id: { in: own.map((i) => i.id) } },
    });
    if (own.length === open.length) {
      await releasePaymentHolds(tx, [id], [partialCreditKey(id)], null);
    }
  }
}

const queuedForSession = z.object({ occurrenceId: z.string() });

/** In the transaction that returns credit or records none owed: ends the hold once no item on the payment is open. */
export async function releaseCreditReturnHoldTx(
  tx: Tx,
  paymentId: string,
  releasedById: string | null,
): Promise<void> {
  const items = await tx.systemEvent.findMany({
    where: { correlationId: partialCreditKey(paymentId) },
    select: { createdAt: true },
  });
  if (items.length === 0) return;
  const open = await openCreditItems(
    tx,
    items.map((i) => ({ ...i, paymentId })),
  );
  if (open.length > 0) return;
  await releasePaymentHolds(
    tx,
    [paymentId],
    [partialCreditKey(paymentId)],
    releasedById,
  );
}

const partialReturnSessions = z.object({
  sessions: z.number().int().positive(),
});

/** How many sessions' credit a partial return gave back; one when it does not say. */
const sessionsReturned = (metadata: unknown): number => {
  const parsed = partialReturnSessions.safeParse(metadata);
  return parsed.success ? parsed.data.sessions : 1;
};

/**
 * The items still open on these payments that hold their earnings. A plan's own item holds nothing, since its tranches
 * stay undated until the return is answered; one queued for a single session once the plan ended finds them dated, so it
 * holds them. A running plan's holds nothing: no one could answer that nothing is owed before the plan ends.
 */
export async function openCreditItemsOn(
  db: PrismaLike,
  paymentIds: readonly string[],
): Promise<{ createdAt: Date; paymentId: string | null }[]> {
  if (paymentIds.length === 0) return [];
  const items = await db.systemEvent.findMany({
    where: { correlationId: { in: paymentIds.map(partialCreditKey) } },
    select: { createdAt: true, correlationId: true, context: true },
  });
  if (items.length === 0) return [];
  const plans = await db.payment.findMany({
    where: {
      id: { in: [...paymentIds] },
      appointment: { is: { mentorshipId: { not: null } } },
    },
    select: {
      id: true,
      appointment: { select: { mentorship: { select: { status: true } } } },
    },
  });
  const planStatus = new Map(
    plans.map((p) => [p.id, p.appointment?.mentorship?.status ?? ""]),
  );
  // A return answers the oldest items first, a plan's own included, so it is matched before those are left out.
  const open = await openCreditItems(
    db,
    items.map(({ createdAt, correlationId, context }) => ({
      createdAt,
      ofSession: queuedForSession.safeParse(context).success,
      paymentId: correlationId?.slice(PARTIAL_CREDIT_PREFIX.length) ?? null,
    })),
  );
  return open.filter((item) => {
    const status = planStatus.get(item.paymentId ?? "");
    return (
      status === undefined ||
      (item.ofSession && ENDED_PLAN_STATUSES.has(status))
    );
  });
}

/**
 * The items still open. A partial-credit item is answered only by an ops credit return after it,
 * each return answering the oldest unanswered items it postdates (as many as the sessions it returned; a return
 * names no session), an ops "no credit owed" close of the payment after it, or no credit still consumed.
 */
export async function openCreditItems<
  T extends { createdAt: Date; paymentId: string | null },
>(db: PrismaLike, items: T[]): Promise<T[]> {
  const ids = [
    ...new Set(items.flatMap((i) => (i.paymentId ? [i.paymentId] : []))),
  ];
  if (ids.length === 0) return items;
  // Sequential: a caller's transaction runs one statement at a time.
  const returns = await db.refund.findMany({
    where: { paymentId: { in: ids }, status: "SUCCEEDED" },
    select: { paymentId: true, createdAt: true, metadata: true },
  });
  const usages = await db.referralCreditUsage.findMany({
    where: { paymentId: { in: ids } },
    select: { paymentId: true, amountPaise: true },
  });
  const closes = await db.systemEvent.findMany({
    where: {
      correlationId: {
        in: ids.map((id) => `${PARTIAL_CREDIT_CLOSED_PREFIX}${id}`),
      },
    },
    select: { correlationId: true, createdAt: true },
  });
  const stillUsed = new Map<string, number>();
  for (const u of usages) {
    stillUsed.set(
      u.paymentId,
      (stillUsed.get(u.paymentId) ?? 0) + Number(u.amountPaise),
    );
  }
  const answered = new Set<T>();
  const byAge = <R extends { createdAt: Date }>(rows: R[]) =>
    [...rows].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  for (const id of ids) {
    const open = byAge(items.filter((i) => i.paymentId === id));
    const partial = byAge(
      returns.filter(
        (r) => r.paymentId === id && isPartialCreditReturn(r.metadata),
      ),
    );
    for (const r of partial) {
      let sessions = sessionsReturned(r.metadata);
      for (const item of open) {
        if (sessions === 0) break;
        if (answered.has(item) || item.createdAt >= r.createdAt) continue;
        answered.add(item);
        sessions -= 1;
      }
    }
  }
  return items.filter((item) => {
    if (!item.paymentId) return true;
    const returnedSince = answered.has(item);
    const closedSince = closes.some(
      (c) =>
        c.correlationId ===
          `${PARTIAL_CREDIT_CLOSED_PREFIX}${item.paymentId}` &&
        c.createdAt > item.createdAt,
    );
    return (
      !returnedSince && !closedSince && (stillUsed.get(item.paymentId) ?? 0) > 0
    );
  });
}
