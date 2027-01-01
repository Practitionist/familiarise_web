/**
 * Referral credit earned through a practice purchase (`lib/payments/go-live.ts`). From the go-live moment it can't be
 * spent, and the vest job closes its referral, takes the unspent rest back and tells the referrer once.
 */
import { Prisma } from "@prisma/client";
import { z } from "zod";

import { withSerializableRetry } from "@/lib/db/serializable-retry";
import {
  flushNotificationsAfter,
  type StagedNotificationBundle,
} from "@/lib/novu/stage-then-attempt";
import { practicePaymentWhere, realPaymentSql } from "@/lib/payments/go-live";
import { sumPaise } from "@/lib/payments/utils/money";
import prisma, { type PrismaLike, type Tx } from "@/lib/prisma";
import { revokeReferralRewards } from "./credit-reversal";
import { stagePracticeCreditRemoved } from "./referral-notify";

const idRows = z.array(z.object({ id: z.string() }));

/** The user's credits earned through a practice purchase, and every credit restored from them; none while no moment is set. */
export async function practiceCreditIds(
  db: Pick<PrismaLike, "$queryRaw">,
  userId: string,
): Promise<string[]> {
  if (practicePaymentWhere() === null) return [];
  const rows = await db.$queryRaw`
    WITH RECURSIVE practice AS (
      SELECT c."id"
      FROM "ReferralCredit" c
      JOIN "Referral" r ON r."id" = c."referralId"
      JOIN "Payment" p  ON p."id" = r."qualifyingPaymentId"
      WHERE c."userId" = ${userId}::uuid
        AND c."source" = 'REFERRAL_BONUS'
        AND NOT (${realPaymentSql("p")})
      UNION
      SELECT c."id"
      FROM "ReferralCredit" c
      JOIN practice x ON c."sourceCreditId" = x."id"
    )
    SELECT "id" FROM practice`;
  return idRows.parse(rows).map((row) => row.id);
}

/** `Referral.voidReason` of a referral that a practice purchase qualified. */
export const PRACTICE_VOID_REASON = "PRACTICE_PURCHASE";

/** Starts a referral that a practice purchase ended over, under a new code; its dead rewards leave the new one's place free. */
export async function restartReferral(
  tx: Tx,
  referralId: string,
  applied: Prisma.ReferralUncheckedUpdateInput,
  now: Date,
) {
  await tx.referralCredit.updateMany({
    where: { referralId },
    data: { referralId: null },
  });
  await tx.expertFeeWaiver.updateMany({
    where: { referralId },
    data: { referralId: null },
  });
  return tx.referral.update({
    where: { id: referralId },
    data: {
      ...applied,
      signedUpAt: now,
      voidReason: null,
      vestedAt: null,
      qualifiedAt: null,
      qualifyingAction: null,
      qualifyingPaymentId: null,
      qualifyingOccurrenceId: null,
      heldAt: null,
      heldReason: null,
      reviewReleasedAt: null,
    },
  });
}

const OPEN_STATUSES = ["QUALIFYING", "HELD", "VESTED"] as const;

/** Referrals a practice purchase qualified that are not closed yet; null while no moment is set. */
function openPracticeReferralWhere(): Prisma.ReferralWhereInput | null {
  const practice = practicePaymentWhere();
  return (
    practice && {
      status: { in: [...OPEN_STATUSES] },
      qualifyingPayment: practice,
    }
  );
}

export async function hasPracticeReferralWork(
  db: Pick<PrismaLike, "referral">,
): Promise<boolean> {
  const where = openPracticeReferralWhere();
  if (!where) return false;
  return (
    (await db.referral.findFirst({ where, select: { id: true } })) !== null
  );
}

/** The referrer's "total earned" and the lifetime cap count real rewards only. */
async function uncountVests(
  tx: Tx,
  userId: string,
  referrals: { id: string; status: string }[],
): Promise<void> {
  const vested = referrals.flatMap((r) =>
    r.status === "VESTED" ? [r.id] : [],
  );
  if (vested.length === 0) return;
  const earned = await tx.referralCredit.aggregate({
    where: {
      userId,
      referralId: { in: vested },
      source: "REFERRAL_BONUS",
      vestedAt: { not: null },
    },
    _sum: { amountPaise: true },
  });
  const earnedPaise = sumPaise(earned._sum.amountPaise);
  await tx.referralCode.updateMany({
    where: {
      userId,
      successfulReferrals: { gte: vested.length },
      totalEarnedPaise: { gte: earnedPaise },
    },
    data: {
      successfulReferrals: { decrement: vested.length },
      totalEarnedPaise: { decrement: earnedPaise },
    },
  });
}

/** Closes one referrer's practice referrals in one transaction, with one notice of what was taken back. */
async function closeForReferrer(userId: string, now: Date): Promise<number> {
  let notices: StagedNotificationBundle = {};
  const closed = await withSerializableRetry(() => {
    notices = {};
    return prisma.$transaction(
      async (tx) => {
        const where = openPracticeReferralWhere();
        if (!where) return 0;
        const referrals = await tx.referral.findMany({
          where: { ...where, referralCode: { userId } },
          select: {
            id: true,
            status: true,
            referralCode: { select: { userId: true } },
          },
        });
        if (referrals.length === 0) return 0;
        for (const { id, status } of referrals) {
          const moved = await tx.referral.updateMany({
            where: { id, status },
            data: { status: "VOID", voidReason: PRACTICE_VOID_REASON },
          });
          if (moved.count !== 1) throw new Error(`Referral ${id} changed`);
        }
        await uncountVests(tx, userId, referrals);
        const { reversedPaise } = await revokeReferralRewards(tx, referrals, {
          reversedBy: "system:go-live",
          reason:
            "earned through a test purchase from before the go-live moment",
          now,
        });
        if (reversedPaise > 0) {
          notices = await stagePracticeCreditRemoved(tx, {
            userId,
            amountPaise: reversedPaise,
          });
        }
        return referrals.length;
      },
      { isolationLevel: "Serializable", timeout: 15_000 },
    );
  });
  await flushNotificationsAfter(notices, "referral.practice_credit_removed");
  return closed;
}

/** One step of the vest job: up to `limit` referrers. The reversal keys and the status CAS make a repeat do nothing. */
export async function closePracticeReferrals(opts: {
  limit: number;
  outOfTime: () => boolean;
  now?: Date;
}): Promise<{
  closed: number;
  failures: { userId: string; error: string }[];
}> {
  const result = {
    closed: 0,
    failures: [] as { userId: string; error: string }[],
  };
  const where = openPracticeReferralWhere();
  if (!where) return result;
  const referrers = await prisma.referralCode.findMany({
    where: { referrals: { some: where } },
    orderBy: { id: "asc" },
    take: opts.limit,
    select: { userId: true },
  });
  for (const { userId } of referrers) {
    if (opts.outOfTime()) break;
    try {
      result.closed += await closeForReferrer(userId, opts.now ?? new Date());
    } catch (err) {
      result.failures.push({
        userId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return result;
}
