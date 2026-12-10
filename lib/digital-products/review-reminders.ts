import prisma from "@/lib/prisma";
import { startDeadlineShare } from "@/lib/cron/run-deadline";
import { withCronLock } from "@/lib/cron/with-cron-lock";
import { createRunFailureReporter } from "@/lib/observability/run-failures";
import {
  REVIEW_REMINDER_MAX_DAYS,
  REVIEW_REMINDER_MIN_DAYS,
} from "@/lib/digital-products/constants";
import type { RemindProductReviewsResult } from "@/lib/digital-products/review-reminder-result";
import {
  stageProductReviewReminderBell,
  type DueReviewReminder,
} from "@/lib/digital-products/review-notices";

/** Purchases one run reminds at most; a longer backlog waits for the next hourly run. */
export const REVIEW_REMINDER_BATCH = 200;
/** The ticker aborts this job at 20 s, so no row starts past three quarters of the start budget (12 s). */
const START_BUDGET_SHARE = 0.75;
const DAY_MS = 24 * 60 * 60 * 1000;
/** How far past the 30-day bound a missed purchase is still counted, so history before the job is never touched. */
const EXPIRED_LOOKBACK_MS = DAY_MS;

/** Opened 5 to 30 days ago, never reminded, not reviewed, product up, buyer not erased; oldest first. */
function duePurchases(now: Date, take: number) {
  const openedBefore = new Date(
    now.getTime() - REVIEW_REMINDER_MIN_DAYS * DAY_MS,
  );
  const openedAfter = new Date(
    now.getTime() - REVIEW_REMINDER_MAX_DAYS * DAY_MS,
  );
  return prisma.$queryRaw<DueReviewReminder[]>`
    SELECT p."id" AS "purchaseId", p."productId", p."buyerId", d."title", d."slug",
      (SELECT lp."id" FROM "ConsulteeProfile" lp WHERE lp."userId" = u."id") AS "learnerProfileId",
      (SELECT ep."id" FROM "ConsultantProfile" ep WHERE ep."userId" = u."id") AS "expertProfileId"
    FROM "DigitalProductPurchase" p
    JOIN "DigitalProduct" d ON d."id" = p."productId"
    JOIN "users" u ON u."id" = p."buyerId"
    WHERE p."status" = 'SUCCEEDED'
      AND p."reviewReminderSentAt" IS NULL
      AND p."firstDownloadedAt" <= ${openedBefore}
      AND p."firstDownloadedAt" >= ${openedAfter}
      AND d."takenDownAt" IS NULL
      AND u."erasedAt" IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM "DigitalProductReview" r
        WHERE r."productId" = p."productId" AND r."buyerId" = p."buyerId"
      )
    ORDER BY p."firstDownloadedAt" ASC, p."id" ASC
    LIMIT ${take}`;
}

/**
 * Stamps as skipped the purchases that would have been due but passed the
 * 30-day bound unreminded within the last day, oldest first so none leaves
 * the look-back while newer ones are counted; answers how many.
 */
function skipExpiredPurchases(now: Date, take: number): Promise<number> {
  const expiredBefore = new Date(
    now.getTime() - REVIEW_REMINDER_MAX_DAYS * DAY_MS,
  );
  const expiredAfter = new Date(expiredBefore.getTime() - EXPIRED_LOOKBACK_MS);
  return prisma.$executeRaw`
    UPDATE "DigitalProductPurchase"
    SET "reviewReminderSentAt" = ${now}, "updatedAt" = now()
    WHERE "reviewReminderSentAt" IS NULL
      AND "id" IN (
        SELECT p."id"
        FROM "DigitalProductPurchase" p
        JOIN "DigitalProduct" d ON d."id" = p."productId"
        JOIN "users" u ON u."id" = p."buyerId"
        WHERE p."status" = 'SUCCEEDED'
          AND p."reviewReminderSentAt" IS NULL
          AND p."firstDownloadedAt" < ${expiredBefore}
          AND p."firstDownloadedAt" >= ${expiredAfter}
          AND d."takenDownAt" IS NULL
          AND u."erasedAt" IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM "DigitalProductReview" r
            WHERE r."productId" = p."productId" AND r."buyerId" = p."buyerId"
          )
        ORDER BY p."firstDownloadedAt" ASC, p."id" ASC
        LIMIT ${take}
      )`;
}

/**
 * Rings each buyer once to say they can rate a product they opened 5 to 30
 * days ago. Each purchase is stamped and its bell staged in one transaction;
 * the relay delivers the bells. A purchase that aged out unreminded is
 * stamped as skipped and counted in `expired`. Failures are reported once per run.
 */
export async function remindProductReviews(
  opts: { limit?: number; now?: Date } = {},
): Promise<RemindProductReviewsResult> {
  const limit = Math.min(
    Math.max(1, opts.limit ?? REVIEW_REMINDER_BATCH),
    REVIEW_REMINDER_BATCH,
  );
  const now = opts.now ?? new Date();
  return withCronLock(
    "remind-product-reviews",
    { failMode: "open" },
    async () => {
      const failures = createRunFailureReporter("digital-products");
      try {
        const outOfTime = startDeadlineShare(START_BUDGET_SHARE);
        let reminded = 0;
        let failed = 0;
        let expired = 0;
        try {
          expired = await skipExpiredPurchases(now, limit);
        } catch (error) {
          failed += 1;
          failures.add("skipExpiredReviewReminders", error);
        }
        const due = await duePurchases(now, limit + 1);
        let hasMore = due.length > limit;
        for (const row of due.slice(0, limit)) {
          if (outOfTime()) {
            hasMore = true;
            break;
          }
          try {
            const bell = await prisma.$transaction((tx) =>
              stageProductReviewReminderBell(tx, row, now),
            );
            if (bell) reminded += 1;
          } catch (error) {
            failed += 1;
            failures.add("remindProductReviews", error, {
              purchaseId: row.purchaseId,
            });
          }
        }
        return {
          scanned: Math.min(due.length, limit),
          reminded,
          failed,
          expired,
          expiredHasMore: expired >= limit,
          hasMore,
        };
      } finally {
        failures.flush();
      }
    },
  );
}
