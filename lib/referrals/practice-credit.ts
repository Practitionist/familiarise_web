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
import {
  passedGoLive,
  practicePaymentWhere,
  realPaymentSql,
} from "@/lib/payments/go-live";
import prisma, { type PrismaLike, type Tx } from "@/lib/prisma";
import { revokeReferralRewards } from "./credit-reversal";
import { stagePracticeCreditRemoved } from "./referral-notify";

const idRows = z.array(z.object({ id: z.string() }));

/** The user's credits earned through a practice purchase, and every credit restored from them; none before the moment. */
export async function practiceCreditIds(
  db: Pick<PrismaLike, "$queryRaw">,
  userId: string,
  now: Date,
): Promise<string[]> {
  if (!passedGoLive(now)) return [];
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

/** Referrals a practice purchase qualified that are not closed yet; null before the moment. */
function openPracticeReferralWhere(
  now: Date,
): Prisma.ReferralWhereInput | null {
  const practice = passedGoLive(now) && practicePaymentWhere();
  return (
    practice && {
      status: { in: [...OPEN_STATUSES] },
      qualifyingPayment: practice,
    }
  );
}

export async function hasPracticeReferralWork(
  db: Pick<PrismaLike, "referral">,
  now: Date,
): Promise<boolean> {
  const where = openPracticeReferralWhere(now);
  if (!where) return false;
  return (
    (await db.referral.findFirst({ where, select: { id: true } })) !== null
  );
}

/** UTC calendar-year and ISO-week (Monday) keys for the per-referrer vest counters. */
export function capKeys(now: Date): { year: string; week: string } {
  const monday = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
  );
  monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
  return {
    year: now.toISOString().slice(0, 4),
    week: monday.toISOString().slice(0, 10),
  };
}

/** The ledger key of a vested reward; its posting holds the amount that vested, which the credit's own no longer may. */
export const vestKey = (creditId: string): string =>
  `referral-vest:${creditId}`;

/** What each referral vested, in paise; an expert referral vests no credit. */
async function vestedPaise(
  tx: Tx,
  userId: string,
  referralIds: string[],
): Promise<Map<string, number>> {
  const credits = await tx.referralCredit.findMany({
    where: {
      userId,
      referralId: { in: referralIds },
      source: "REFERRAL_BONUS",
    },
    select: { id: true, referralId: true },
  });
  const posted = await tx.ledgerEntry.findMany({
    where: {
      direction: "CREDIT",
      transaction: {
        idempotencyKey: { in: credits.map((c) => vestKey(c.id)) },
      },
    },
    select: {
      amountPaise: true,
      transaction: { select: { idempotencyKey: true } },
    },
  });
  const byKey = new Map(
    posted.map((e) => [e.transaction.idempotencyKey, e.amountPaise]),
  );
  return new Map(
    credits.flatMap(({ id, referralId }) =>
      referralId ? [[referralId, byKey.get(vestKey(id)) ?? 0]] : [],
    ),
  );
}

/** The referrer's "total earned" and every cap count real rewards only. */
async function uncountVests(
  tx: Tx,
  userId: string,
  referrals: { id: string; status: string; vestedAt: Date | null }[],
): Promise<void> {
  const vested = referrals.filter((r) => r.status === "VESTED");
  if (vested.length === 0) return;
  const code = await tx.referralCode.findUnique({ where: { userId } });
  if (!code) return;
  const paise = await vestedPaise(
    tx,
    userId,
    vested.map((r) => r.id),
  );
  const less = (have: number, gone: number) => Math.max(0, have - gone);
  const earned = (of: typeof vested) =>
    of.reduce((sum, r) => sum + (paise.get(r.id) ?? 0), 0);
  // A counter of another year or week starts over by itself.
  const inPeriod = (period: "year" | "week", key: string) =>
    vested.filter((r) => r.vestedAt && capKeys(r.vestedAt)[period] === key);
  const thisYear = inPeriod("year", code.capYear);
  const withCredit = (r: { id: string }) => paise.has(r.id);
  await tx.referralCode.update({
    where: { userId },
    data: {
      successfulReferrals: less(code.successfulReferrals, vested.length),
      totalEarnedPaise: less(code.totalEarnedPaise, earned(vested)),
      yearRewardPaise: less(code.yearRewardPaise, earned(thisYear)),
      yearExpertVests: less(
        code.yearExpertVests,
        thisYear.filter((r) => !withCredit(r)).length,
      ),
      weekVests: less(
        code.weekVests,
        inPeriod("week", code.capWeek).filter(withCredit).length,
      ),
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
        const where = openPracticeReferralWhere(now);
        if (!where) return 0;
        const referrals = await tx.referral.findMany({
          where: { ...where, referralCode: { userId } },
          select: {
            id: true,
            status: true,
            vestedAt: true,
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
  const now = opts.now ?? new Date();
  const where = openPracticeReferralWhere(now);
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
      result.closed += await closeForReferrer(userId, now);
    } catch (err) {
      result.failures.push({
        userId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return result;
}
