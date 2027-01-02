/**
 * Who may send or commit refunds from the back office, and how much.
 *
 * STAFF are bounded on every door that refunds: support refunds, platform cancels, seat removals, and
 * session decisions, which count when decided even if a later job sends the money. At most ₹5,000 refunded per
 * payment, counted across every live refund and approved support remedy on it, and at most ₹30,000 per staff
 * member over a rolling 24 hours, summed from their own ops-log rows, each counting what it moved or the
 * reservation it wrote before money could move. ADMIN executes above those limits, including a remedy they
 * recommended themselves.
 */

import type { Prisma, PlatformRole } from "@prisma/client";

import type { Tx } from "@/lib/prisma";
import { acquireLock, releaseLock } from "@/lib/redis";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import {
  BOUNDED_REFUND_ACTIONS,
  SESSION_REFUND_ACTIONS,
  STAFF_REFUND_PER_PAYMENT_PAISE,
  STAFF_REFUND_ROLLING_PAISE,
} from "@/lib/support/staff-refund-limits";
import { formatCurrencyAmountDroppingZeroFraction } from "@/utils/formatting";

const STAFF_REFUND_ROLLING_WINDOW_MS = 24 * 60 * 60 * 1000;
const rupees = (paise: number) =>
  formatCurrencyAmountDroppingZeroFraction(paise, "INR");
const STAFF_REFUND_LOCK_TTL_MS = 120_000;
/** An approval this recent may still be sending its refund outside any transaction. */
export const SUPPORT_REFUND_SEND_GRACE_MS = 15 * 60 * 1000;

/** A whole, positive paise field of an audit row's `after`, else 0. */
function paiseField(after: Prisma.JsonValue | null, key: string): number {
  if (!after || typeof after !== "object" || Array.isArray(after)) return 0;
  const value = after[key];
  return typeof value === "number" && Number.isInteger(value) && value > 0
    ? value
    : 0;
}

/**
 * What a bounded refund's audit row holds against the limit: what it moved, or
 * the reservation written before money could move, until a known outcome clears it.
 */
function countedPaiseOf(after: Prisma.JsonValue | null): number {
  return Math.max(
    paiseField(after, "movedPaise"),
    paiseField(after, "reservedPaise"),
  );
}

const SESSION_ACTIONS: ReadonlySet<string> = new Set(SESSION_REFUND_ACTIONS);

/**
 * What this actor's bounded rows of the trailing 24 hours count, leaving out `exceptOpsActionId`: the total, and
 * the part each session holds.
 */
async function countedRefunds(
  db: Pick<Tx, "opsActionLog">,
  actorUserId: string,
  now: Date,
  exceptOpsActionId?: string,
): Promise<{ totalPaise: number; bySession: ReadonlyMap<string, number> }> {
  const rows = await db.opsActionLog.findMany({
    where: {
      actorUserId,
      ...(exceptOpsActionId ? { id: { not: exceptOpsActionId } } : {}),
      action: { in: [...BOUNDED_REFUND_ACTIONS] },
      createdAt: {
        gte: new Date(now.getTime() - STAFF_REFUND_ROLLING_WINDOW_MS),
      },
    },
    select: { action: true, targetId: true, after: true },
  });
  return sumCountedRefunds(rows);
}

/** What bounded refund rows add up to: a session decided more than once counts its largest figure once. */
export function sumCountedRefunds(
  rows: readonly {
    action: string;
    targetId: string;
    after: Prisma.JsonValue | null;
  }[],
): { totalPaise: number; bySession: ReadonlyMap<string, number> } {
  const bySession = new Map<string, number>();
  let totalPaise = 0;
  for (const row of rows) {
    const paise = countedPaiseOf(row.after);
    if (!SESSION_ACTIONS.has(row.action)) {
      totalPaise += paise;
      continue;
    }
    const held = bySession.get(row.targetId) ?? 0;
    if (paise <= held) continue;
    bySession.set(row.targetId, paise);
    totalPaise += paise - held;
  }
  return { totalPaise, bySession };
}

/**
 * Paise this actor moved or reserved through bounded refund doors in the trailing
 * 24 hours, leaving out `exceptOpsActionId`: the row that reserves the refund being checked.
 */
export async function rollingRefundPaise(
  db: Pick<Tx, "opsActionLog">,
  actorUserId: string,
  now: Date,
  exceptOpsActionId?: string,
): Promise<number> {
  return (await countedRefunds(db, actorUserId, now, exceptOpsActionId))
    .totalPaise;
}

const roomBelow = (countedPaise: number) =>
  Math.max(0, STAFF_REFUND_ROLLING_PAISE - countedPaise);

/**
 * What a staff member may still refund before the rolling limit, never below
 * zero. The refund dialog shows this figure and `assertBoundedRefund` refuses
 * a refund above it.
 */
export async function staffRefundRoomPaise(
  db: Pick<Tx, "opsActionLog">,
  actorUserId: string,
  now: Date,
  exceptOpsActionId?: string,
): Promise<number> {
  return roomBelow(
    await rollingRefundPaise(db, actorUserId, now, exceptOpsActionId),
  );
}

/** Live refunds per payment that no support remedy owns: cancels and direct refunds from any door. */
export async function liveNonRemedyRefundPaiseByPayment(
  db: Pick<Tx, "refund">,
  paymentIds: string[],
): Promise<Map<string, number>> {
  const live = new Map<string, number>();
  if (paymentIds.length === 0) return live;
  const rows = await db.refund.findMany({
    where: {
      paymentId: { in: paymentIds },
      status: { in: ["PENDING", "SUCCEEDED"] },
      deletedAt: null,
      supportRecommendation: { is: null },
    },
    select: { paymentId: true, amountPaise: true },
  });
  for (const row of rows)
    live.set(
      row.paymentId,
      (live.get(row.paymentId) ?? 0) + Number(row.amountPaise),
    );
  return live;
}

/**
 * Approved, unvoided support remedies plus other live refunds per payment: the sent
 * part of what the per-payment limit counts (`readCommittedRefunds` adds the unsent). A remedy's own refund counts once, as the remedy.
 * `excludeRecommendationId` leaves out the remedy being priced.
 */
export async function committedSupportPaiseByPayment(
  db: Pick<Tx, "supportFinancialRecommendation" | "refund">,
  paymentIds: string[],
  { excludeRecommendationId }: { excludeRecommendationId?: string } = {},
): Promise<Map<string, number>> {
  const committed = await liveNonRemedyRefundPaiseByPayment(db, paymentIds);
  if (paymentIds.length === 0) return committed;
  // A void clears `approved`, so `isApproved: true` is exactly the live remedies.
  const rows = await db.supportFinancialRecommendation.findMany({
    where: {
      paymentId: { in: paymentIds },
      isApproved: true,
      ...(excludeRecommendationId
        ? { id: { not: excludeRecommendationId } }
        : {}),
    },
    select: { paymentId: true, amountPaise: true },
  });
  for (const row of rows)
    committed.set(
      row.paymentId,
      (committed.get(row.paymentId) ?? 0) + Number(row.amountPaise),
    );
  return committed;
}

/** Approved remedies with no live refund yet. */
export async function unsentSupportPaiseByPayment(
  db: Pick<Tx, "supportFinancialRecommendation">,
  paymentIds: string[],
  { excludeRecommendationId }: { excludeRecommendationId?: string } = {},
): Promise<Map<string, number>> {
  const unsent = new Map<string, number>();
  if (paymentIds.length === 0) return unsent;
  const rows = await db.supportFinancialRecommendation.findMany({
    where: {
      paymentId: { in: paymentIds },
      isApproved: true,
      ...(excludeRecommendationId && { id: { not: excludeRecommendationId } }),
      NOT: { refund: { status: { in: ["PENDING", "SUCCEEDED"] } } },
    },
    select: { paymentId: true, amountPaise: true },
  });
  for (const { paymentId, amountPaise } of rows) {
    unsent.set(paymentId, (unsent.get(paymentId) ?? 0) + Number(amountPaise));
  }
  return unsent;
}

export interface RefundCharge {
  paymentId: string;
  /** New money this action sends back; 0 for a decline or a keyed replay. */
  newPaise: number;
  /** Money already refunded or committed on the payment, sent or not (`readCommittedRefunds`). */
  priorPaise: number;
}

export interface MoneyActor {
  userId: string;
  role: PlatformRole | null;
  /** The door's audit row that already reserves this refund, so the limit counts it once. */
  reservingOpsActionId?: string;
  /** The session the action decides: what the actor's earlier rows on it hold already covers its refund. */
  decidedSessionId?: string;
}

/** Refuses a STAFF refund above the per-payment or rolling limit; ADMIN passes. */
export async function assertBoundedRefund(
  db: Pick<Tx, "opsActionLog">,
  actor: MoneyActor,
  charges: RefundCharge[],
  now = new Date(),
): Promise<void> {
  if (actor.role === "ADMIN") return;
  if (actor.role !== "STAFF") {
    throw new OpsRefusal(
      "FORBIDDEN",
      "This action is not available to your role.",
      403,
    );
  }
  const moving = charges.filter((charge) => charge.newPaise > 0);
  if (moving.length === 0) return;
  if (
    moving.some(
      (charge) =>
        charge.priorPaise + charge.newPaise > STAFF_REFUND_PER_PAYMENT_PAISE,
    )
  ) {
    throw new OpsRefusal(
      "ADMIN_REQUIRED",
      `Refunds above ${rupees(STAFF_REFUND_PER_PAYMENT_PAISE)} on one payment need an admin.`,
      403,
    );
  }
  const total = moving.reduce((sum, charge) => sum + charge.newPaise, 0);
  const counted = await countedRefunds(
    db,
    actor.userId,
    now,
    actor.reservingOpsActionId,
  );
  const held = counted.bySession.get(actor.decidedSessionId ?? "") ?? 0;
  if (total - held > roomBelow(counted.totalPaise)) {
    throw new OpsRefusal(
      "STAFF_DAILY_LIMIT",
      `You have reached the ${rupees(STAFF_REFUND_ROLLING_PAISE)} staff refund limit for the last 24 hours; an admin must send this refund.`,
      403,
    );
  }
}

async function takeRefundLock(
  key: string,
  refusal: OpsRefusal,
): Promise<() => Promise<void>> {
  const token = await acquireLock(key, STAFF_REFUND_LOCK_TTL_MS);
  if (!token) throw refusal;
  return () => releaseLock(key, token);
}

/**
 * Serializes STAFF refunds from the limit check until the decision is stored: one at a time per member, for the rolling
 * limit, and per booking whoever decides, for the per-payment one. `bookingRef` is the payment's appointment, or the
 * payment itself on no booking. Both are refused when taken, never waited for, and are taken before any appointment or
 * row lock. The door releases them after its ops-log row is written; the TTL covers a lost release.
 */
export async function lockStaffRefunds(
  actor: MoneyActor,
  bookingRef: string,
): Promise<() => Promise<void>> {
  if (actor.role !== "STAFF") return () => Promise.resolve();
  const releaseMember = await takeRefundLock(
    `staff-refund:${actor.userId}`,
    new OpsRefusal(
      "STAFF_REFUND_IN_PROGRESS",
      "Another refund of yours is still being sent. Try again in a moment.",
    ),
  );
  try {
    const releaseBooking = await takeRefundLock(
      `staff-refund-booking:${bookingRef}`,
      new OpsRefusal(
        "BOOKING_REFUND_IN_PROGRESS",
        "Another staff member's refund on this booking is still being decided. Try again in a moment.",
      ),
    );
    return async () => {
      await releaseBooking();
      await releaseMember();
    };
  } catch (error) {
    await releaseMember();
    throw error;
  }
}
