import { Prisma } from "@prisma/client";

import prisma from "@/lib/prisma";
import { withCronLock } from "@/lib/cron/with-cron-lock";
import { startDeadline, untilAborted } from "@/lib/cron/run-deadline";
import { withSerializableRetry } from "@/lib/db/serializable-retry";
import { createRunFailureReporter } from "@/lib/observability/run-failures";
import { RETURNED_DISPUTE_STATUSES } from "@/lib/payments/refundable-balance";
import { recomputeConsultantRating } from "@/lib/reviews";

/** A refund's transaction can commit after a recompute that began later than the refund's stamp. */
const SETTLE_MARGIN = "5 minutes";
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

export interface CatchUpReviewScoresResult {
  found: number;
  recomputed: number;
  failed: number;
  /** Experts were left for the next run by the limit or the time budget. */
  hasMore: boolean;
}

/**
 * Experts, by id, with a live review of a booking whose payment had a refund
 * reach SUCCEEDED, or a dispute reach a returned ending, after their score was
 * last computed (or never computed). There is no time window: an expert stays
 * eligible until a recompute stamps `ratingAggregatedAt`. A credit given back
 * always lands with a SUCCEEDED refund row in the same transaction.
 */
async function expertsToCatchUp(take: number): Promise<string[]> {
  const returned = [...RETURNED_DISPUTE_STATUSES];
  const rows = await prisma.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT ep.id
    FROM "ExpertProfile" ep
    WHERE EXISTS (
      SELECT 1
      FROM "ExpertReview" r
      JOIN "Payment" p ON p."appointmentId" = r."appointmentId" AND p."deletedAt" IS NULL
      WHERE r."expertProfileId" = ep.id AND r."deletedAt" IS NULL
        AND (
          EXISTS (
            SELECT 1 FROM "Refund" f
            WHERE f."paymentId" = p.id AND f.status = 'SUCCEEDED' AND f."deletedAt" IS NULL
              AND (ep."ratingAggregatedAt" IS NULL
                   OR f."updatedAt" > ep."ratingAggregatedAt" - ${SETTLE_MARGIN}::interval)
          )
          OR EXISTS (
            SELECT 1 FROM "Dispute" d
            WHERE d."paymentId" = p.id AND d.status::text = ANY(${returned})
              AND (ep."ratingAggregatedAt" IS NULL
                   OR d."updatedAt" > ep."ratingAggregatedAt" - ${SETTLE_MARGIN}::interval)
          )
        )
    )
    ORDER BY ep.id
    LIMIT ${take}
  `);
  return rows.map((row) => row.id);
}

/**
 * Recomputes the score of every expert a settled refund, a lost chargeback or
 * returned credits has touched since their score was last computed, oldest id
 * first, one Serializable transaction each. Failures are reported once per run.
 */
export async function catchUpReviewScores(
  opts: { limit?: number; now?: Date } = {},
): Promise<CatchUpReviewScoresResult> {
  const limit = Math.min(Math.max(1, opts.limit ?? DEFAULT_LIMIT), MAX_LIMIT);
  const now = opts.now ?? new Date();
  return withCronLock(
    "catch-up-review-scores",
    { failMode: "open" },
    async (lease) => {
      const outOfTime = untilAborted(startDeadline(), lease.signal);
      const failures = createRunFailureReporter("reviews");
      try {
        const ids = await expertsToCatchUp(limit + 1);
        const batch = ids.slice(0, limit);
        let hasMore = ids.length > limit;
        let recomputed = 0;
        let failed = 0;
        for (const id of batch) {
          if (outOfTime()) {
            hasMore = true;
            break;
          }
          try {
            await withSerializableRetry(() =>
              prisma.$transaction(
                (tx) => recomputeConsultantRating(tx, id, now),
                {
                  isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
                },
              ),
            );
            recomputed += 1;
          } catch (error) {
            failed += 1;
            failures.add("catchUpReviewScore", error, {
              expertProfileId: id,
            });
          }
        }
        return { found: batch.length, recomputed, failed, hasMore };
      } finally {
        failures.flush();
      }
    },
  );
}
