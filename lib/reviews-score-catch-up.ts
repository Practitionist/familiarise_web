import { Prisma } from "@prisma/client";

import prisma from "@/lib/prisma";
import { readJobCheckpoint, withCronLock } from "@/lib/cron/with-cron-lock";
import { startDeadline, untilAborted } from "@/lib/cron/run-deadline";
import { withSerializableRetry } from "@/lib/db/serializable-retry";
import { createRunFailureReporter } from "@/lib/observability/run-failures";
import { RETURNED_DISPUTE_STATUSES } from "@/lib/payments/refundable-balance";
import { recomputeConsultantRating } from "@/lib/reviews";

/** A score stamped before this instant was computed under earlier scoring rules and is recomputed once. */
const SCORING_RULES_CHANGED_AT = new Date("2026-12-20T00:00:00Z");
/** A refund's transaction can commit after a recompute that began later than the refund's stamp. */
const SETTLE_MARGIN = "5 minutes";
/** Experts examined per statement; a run reads windows until its slice or its time is spent. */
const SCAN_WINDOW = 500;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

export interface CatchUpReviewScoresResult {
  /** Due experts this run tried. */
  found: number;
  recomputed: number;
  failed: number;
  /** The run stopped before the last expert; the next run resumes after `checkpoint`. */
  hasMore: boolean;
  /** The last expert id this run handled, or null once a pass reached the end. */
  checkpoint: string | null;
}

/**
 * The next window of experts after `after`, by id, each with whether its score
 * is due: never computed, computed before the scoring rules changed, or older
 * than a refund reaching SUCCEEDED or a dispute reaching a returned ending on a
 * live review's booking. A credit given back always lands with a SUCCEEDED
 * refund row in the same transaction.
 */
async function nextWindow(
  after: string | null,
): Promise<{ id: string; due: boolean }[]> {
  const returned = [...RETURNED_DISPUTE_STATUSES];
  return prisma.$queryRaw<{ id: string; due: boolean }[]>(Prisma.sql`
    SELECT ep.id, (
      ep."ratingAggregatedAt" IS NULL
      OR ep."ratingAggregatedAt" < ${SCORING_RULES_CHANGED_AT}
      OR EXISTS (
        SELECT 1
        FROM "ExpertReview" r
        JOIN "Payment" p ON p."appointmentId" = r."appointmentId" AND p."deletedAt" IS NULL
        WHERE r."expertProfileId" = ep.id AND r."deletedAt" IS NULL
          AND (
            EXISTS (
              SELECT 1 FROM "Refund" f
              WHERE f."paymentId" = p.id AND f.status = 'SUCCEEDED' AND f."deletedAt" IS NULL
                AND f."updatedAt" > ep."ratingAggregatedAt" - ${SETTLE_MARGIN}::interval
            )
            OR EXISTS (
              SELECT 1 FROM "Dispute" d
              WHERE d."paymentId" = p.id AND d.status = ANY(${returned}::"DisputeStatus"[])
                AND d."updatedAt" > ep."ratingAggregatedAt" - ${SETTLE_MARGIN}::interval
            )
          )
      )
    ) AS due
    FROM "ExpertProfile" ep
    WHERE ${after}::uuid IS NULL OR ep.id > ${after}::uuid
    ORDER BY ep.id
    LIMIT ${SCAN_WINDOW}
  `);
}

/**
 * Recomputes the score of every expert whose score is due, walking experts by
 * id from the last run's checkpoint, one Serializable transaction each. An
 * expert that fails is passed over and tried again on the next pass; failures
 * are reported once per run.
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
      let cursor = await readJobCheckpoint("catch-up-review-scores");
      let found = 0;
      let recomputed = 0;
      let failed = 0;
      try {
        for (;;) {
          const window = await nextWindow(cursor);
          for (const { id, due } of window) {
            if (due && (found >= limit || outOfTime())) {
              return {
                found,
                recomputed,
                failed,
                hasMore: true,
                checkpoint: cursor,
              };
            }
            cursor = id;
            if (!due) continue;
            found += 1;
            try {
              await withSerializableRetry(() =>
                prisma.$transaction(
                  (tx) => recomputeConsultantRating(tx, id, now),
                  {
                    isolationLevel:
                      Prisma.TransactionIsolationLevel.Serializable,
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
          if (window.length < SCAN_WINDOW) {
            return {
              found,
              recomputed,
              failed,
              hasMore: false,
              checkpoint: null,
            };
          }
          if (outOfTime()) {
            return {
              found,
              recomputed,
              failed,
              hasMore: true,
              checkpoint: cursor,
            };
          }
        }
      } finally {
        failures.flush();
      }
    },
  );
}
