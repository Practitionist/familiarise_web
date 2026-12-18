/**
 * Who may move support and platform-cancel refunds, and how much.
 *
 * STAFF execute bounded refunds: at most ₹5,000 refunded per payment, counted
 * across every live refund and approved support remedy on it, and at most ₹30,000 per staff
 * member over a rolling 24 hours, summed from their own ops-log rows, each counting
 * what it moved or the reservation it wrote before money could move. ADMIN
 * executes above those limits, including a remedy they recommended themselves.
 */

import type { Prisma, PlatformRole } from "@prisma/client";

import type { Tx } from "@/lib/prisma";
import { acquireLock, releaseLock } from "@/lib/redis";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import {
  BOUNDED_REFUND_ACTIONS,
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
  const rows = await db.opsActionLog.findMany({
    where: {
      actorUserId,
      ...(exceptOpsActionId ? { id: { not: exceptOpsActionId } } : {}),
      action: { in: [...BOUNDED_REFUND_ACTIONS] },
      createdAt: {
        gte: new Date(now.getTime() - STAFF_REFUND_ROLLING_WINDOW_MS),
      },
    },
    select: { after: true },
  });
  return rows.reduce((sum, row) => sum + countedPaiseOf(row.after), 0);
}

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
  const rolling = await rollingRefundPaise(
    db,
    actorUserId,
    now,
    exceptOpsActionId,
  );
  return Math.max(0, STAFF_REFUND_ROLLING_PAISE - rolling);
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
 * Approved, unvoided support remedies plus other live refunds per payment: the
 * `priorPaise` the per-payment staff limit counts. A remedy's own refund counts once, as the remedy.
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

export interface RefundCharge {
  paymentId: string;
  /** New money this action sends back; 0 for a decline or a keyed replay. */
  newPaise: number;
  /** Money already refunded or committed on the payment by other refunds and remedies. */
  priorPaise: number;
}

export interface MoneyActor {
  userId: string;
  role: PlatformRole | null;
  /** The door's audit row that already reserves this refund, so the limit counts it once. */
  reservingOpsActionId?: string;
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
  const room = await staffRefundRoomPaise(
    db,
    actor.userId,
    now,
    actor.reservingOpsActionId,
  );
  if (total > room) {
    throw new OpsRefusal(
      "STAFF_DAILY_LIMIT",
      `You have reached the ${rupees(STAFF_REFUND_ROLLING_PAISE)} staff refund limit for the last 24 hours; an admin must send this refund.`,
      403,
    );
  }
}

/**
 * Serializes one staff member's bounded refunds, so parallel requests cannot
 * each pass the rolling limit before the others' ops-log rows land. The door
 * releases it after its ops-log row is written; the TTL covers a lost release.
 */
export async function lockStaffRefunds(
  actor: MoneyActor,
): Promise<() => Promise<void>> {
  if (actor.role !== "STAFF") return () => Promise.resolve();
  const key = `staff-refund:${actor.userId}`;
  const token = await acquireLock(key, STAFF_REFUND_LOCK_TTL_MS);
  if (!token)
    throw new OpsRefusal(
      "STAFF_REFUND_IN_PROGRESS",
      "Another refund of yours is still being sent. Try again in a moment.",
    );
  return () => releaseLock(key, token);
}
