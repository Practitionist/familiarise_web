import type { Prisma } from "@prisma/client";

import type { Db } from "@/lib/prisma";
import { isOrgFundedLegs } from "@/lib/payments/org-funded";
import { formatDateLabel } from "@/lib/time/display";
import { resolveViewerZone } from "@/lib/time/viewer-zone";

/** A learner may take this many free trials in any 30 days across every expert, counted afresh once they buy. */
export const MAX_FREE_TRIALS = 3;
export const FREE_TRIAL_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
export const FREE_TRIAL_LIMIT_CODE = "FREE_TRIAL_LIMIT";

type Learner = { learnerProfileId: string; learnerUserId: string };

/** The learner's captured payments for bookings, a paid trial included. */
const boughtWhere = (userId: string, since: Date) =>
  ({
    userId,
    paymentStatus: "SUCCEEDED",
    amountPaise: { gt: 0 },
    appointmentId: { not: null },
    deletedAt: null,
    createdAt: { gt: since },
  }) satisfies Prisma.PaymentWhereInput;

/** When the learner last bought a booking with their own money, purchases refunded in full left out. */
async function lastBoughtAt(
  db: Pick<Db, "payment">,
  userId: string,
  since: Date,
): Promise<Date | null> {
  const payments = await db.payment.findMany({
    where: boughtWhere(userId, since),
    orderBy: { createdAt: "desc" },
    select: {
      amountPaise: true,
      createdAt: true,
      capturedAt: true,
      legs: { select: { source: true } },
      refunds: {
        where: { status: "SUCCEEDED" },
        select: { amountPaise: true },
      },
    },
    relationLoadStrategy: "join",
  });
  const kept = payments.filter(
    (p) =>
      !isOrgFundedLegs(p.legs) &&
      p.refunds.reduce((sum, r) => sum + Number(r.amountPaise), 0) <
        Number(p.amountPaise),
  );
  const times = kept.map((p) => (p.capturedAt ?? p.createdAt).getTime());
  return times.length > 0 ? new Date(Math.max(...times)) : null;
}

/**
 * When the learner may book a free trial again, or null when they may now. A cancelled trial counts only when the
 * learner cancelled it. The booking asks again under the learner's lock; a page asks to say so before a time is picked.
 */
export async function freeTrialAgainAt(
  db: Pick<Db, "trial" | "payment" | "bookingStatusHistory">,
  { learnerProfileId, learnerUserId }: Learner,
  now: Date,
): Promise<Date | null> {
  const windowStart = new Date(now.getTime() - FREE_TRIAL_WINDOW_MS);
  const recent = await db.trial.findMany({
    where: {
      learnerProfileId,
      agreedPricePaise: 0,
      requestedAt: { gt: windowStart },
    },
    orderBy: { requestedAt: "desc" },
    select: { id: true, status: true, requestedAt: true },
  });
  // Most learners are far from the limit, and cost one read.
  if (recent.length < MAX_FREE_TRIALS) return null;

  const cancelled = recent.filter((t) => t.status === "CANCELLED");
  const [boughtAt, ownCancels] = await Promise.all([
    lastBoughtAt(db, learnerUserId, windowStart),
    cancelled.length === 0
      ? []
      : db.bookingStatusHistory.findMany({
          where: {
            entity: "TRIAL",
            entityId: { in: cancelled.map((t) => t.id) },
            toStatus: "CANCELLED",
            actorUserId: learnerUserId,
          },
          select: { entityId: true },
        }),
  ]);
  const cancelledByLearner = new Set(ownCancels.map((row) => row.entityId));
  const counted = recent.filter(
    (t) =>
      (t.status !== "CANCELLED" || cancelledByLearner.has(t.id)) &&
      (!boughtAt || t.requestedAt > boughtAt),
  );
  if (counted.length < MAX_FREE_TRIALS) return null;
  const frees = counted[MAX_FREE_TRIALS - 1].requestedAt;
  return new Date(frees.getTime() + FREE_TRIAL_WINDOW_MS);
}

/** Why a free trial can't be booked now, and the two ways it can be. */
export function freeTrialLimitMessage(
  againAt: Date,
  timezone: string | null | undefined,
): string {
  const zone = resolveViewerZone({
    userTimezone: timezone,
    fallbackZone: "Asia/Kolkata",
  });
  return `You've booked ${MAX_FREE_TRIALS} free trials in the last 30 days. You can book another after ${formatDateLabel(againAt, { zone })}, or as soon as you've paid for any booking.`;
}
