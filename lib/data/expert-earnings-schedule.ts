import "server-only";

import {
  EarningStatus,
  GatewayPayoutStatus,
  PayoutStatus,
} from "@prisma/client";
import { z } from "zod";
import prisma from "@/lib/prisma";
import {
  SCHEDULE_PLAN_TYPES,
  type EarningsScheduleRow,
} from "@/lib/dashboard/earnings-schedule";
import { realPaymentSql } from "@/lib/payments/go-live";
import { sumPaise } from "@/lib/payments/utils/money";
import { NO_MONEY_OWED_PAYMENT } from "@/scripts/earnings/release-earnings";
import { MAX_PAYOUT_ATTEMPTS } from "@/lib/payments/payouts/constants";

/** Paid and refunded earnings stay on the schedule this long after they settled. */
export const SCHEDULE_SETTLED_DAYS = 90;

const rawRowSchema = z.object({
  planType: z.enum(SCHEDULE_PLAN_TYPES),
  planId: z.string().nullable(),
  title: z.string().nullable(),
  appointmentId: z.string().nullable(),
  startedOn: z.date().nullable(),
  ordinal: z.number().int().nullable(),
  status: z.nativeEnum(EarningStatus),
  holdUntilAt: z.date().nullable(),
  wasPaid: z.boolean(),
  payoutStatus: z.nativeEnum(PayoutStatus).nullable(),
  payoutSubmitted: z.boolean(),
  payoutGatewayStatus: z.nativeEnum(GatewayPayoutStatus).nullable(),
  payoutAttempt: z.number().int().nullable(),
  retryPaise: z.bigint().nullable(),
  disputeHold: z.boolean(),
  refundTiming: z.enum(["before", "after", "mixed"]).nullable(),
  reversalsRecorded: z.boolean(),
  refundedBeforePayoutPaise: z.bigint(),
  takenBackAfterPayoutPaise: z.bigint(),
  moneyOwed: z.boolean(),
  sharePaise: z.bigint(),
  refundedPaise: z.bigint(),
  paidAt: z.date().nullable(),
  earningOrders: z.array(z.number().int()),
  earningNets: z.array(z.bigint()),
});

/**
 * Every earning of one expert, personal and organisation-funded (one payout
 * carries both), summed per booking, part and state: every unsettled earning,
 * and those paid or refunded in the last 90 days, each unsettled one also
 * listed in the batch's order, with its reversal rows' split where they cover its
 * refunded share. Two statements: the earnings the batch would leave for money
 * owed on their payment, by the batch's own predicate, then the grouped read
 * that marks them.
 */
export async function readEarningsSchedule(
  expertProfileId: string,
  now: Date,
): Promise<EarningsScheduleRow[]> {
  // The batch takes a READY earning only while nothing is owed on its payment (BATCHABLE_EARNINGS).
  const owed = await prisma.expertEarnings.findMany({
    where: {
      expertProfileId,
      status: { in: [EarningStatus.READY, EarningStatus.PENDING] },
      NOT: { payment: NO_MONEY_OWED_PAYMENT },
    },
    select: { id: true },
  });
  const owedIds = owed.map((e) => e.id);
  const raw = await prisma.$queryRaw<unknown[]>`
    SELECT
      CASE WHEN a."classId" IS NOT NULL THEN 'class'
           WHEN a."mentorshipId" IS NOT NULL OR t."id" IS NOT NULL THEN 'mentorship'
           WHEN a."webinarId" IS NOT NULL THEN 'webinar'
           WHEN a."consultationId" IS NOT NULL THEN 'consultation'
           WHEN dpp."id" IS NOT NULL THEN 'product'
           ELSE 'other' END                                  AS "planType",
      COALESCE(c."classPlanId", m."mentorshipPlanId", t."mentorshipPlanId",
               w."webinarPlanId", con."consultationPlanId", dpp."productId")::text
                                                             AS "planId",
      COALESCE(cp."title", mp."title", tp."title", wp."title", conp."title",
               dp."title")                                   AS "title",
      pay."appointmentId"::text                              AS "appointmentId",
      s."startedOn"                                          AS "startedOn",
      e."cycleOrdinal"                                       AS "ordinal",
      e."status"::text                                       AS "status",
      e."holdUntilAt"                                        AS "holdUntilAt",
      (e."paidAt" IS NOT NULL)                               AS "wasPaid",
      po."status"::text                                      AS "payoutStatus",
      (po."providerPayoutId" IS NOT NULL)                    AS "payoutSubmitted",
      po."gatewayStatus"::text                               AS "payoutGatewayStatus",
      po."attempt"::int                                      AS "payoutAttempt",
      rt."paise"::bigint                                     AS "retryPaise",
      (dh."held" IS NOT NULL)                                AS "disputeHold",
      CASE WHEN e."refundedSharePaise" = 0 OR e."paidAt" IS NULL THEN NULL
           WHEN rf."first" > e."paidAt" THEN 'after'
           WHEN rf."last" < e."paidAt" THEN 'before'
           ELSE 'mixed' END                                  AS "refundTiming",
      -- Rows that sum to less than the refunded share miss a reversal made before they were kept.
      (e."refundedSharePaise" > 0
       AND rv."recorded" = e."refundedSharePaise")           AS "reversalsRecorded",
      (e."id" = ANY(${owedIds}::uuid[]))                     AS "moneyOwed",
      SUM(e."expertSharePaise")::bigint                      AS "sharePaise",
      SUM(e."refundedSharePaise")::bigint                    AS "refundedPaise",
      MAX(e."paidAt")                                        AS "paidAt",
      SUM(rv."refundedUnpaid")::bigint                       AS "refundedBeforePayoutPaise",
      SUM(rv."takenBack")::bigint                            AS "takenBackAfterPayoutPaise",
      COALESCE(array_agg(e."batchOrder"::int ORDER BY e."batchOrder")
               FILTER (WHERE e."status" IN ('READY', 'PENDING', 'BATCHED')),
               '{}'::int[])                                  AS "earningOrders",
      COALESCE(array_agg(GREATEST(e."expertSharePaise" - e."refundedSharePaise", 0)
                         ORDER BY e."batchOrder")
               FILTER (WHERE e."status" IN ('READY', 'PENDING', 'BATCHED')),
               '{}'::bigint[])                               AS "earningNets"
    FROM (
      -- The batch takes an expert's earnings oldest first: createdAt, then id.
      SELECT x.*, ROW_NUMBER() OVER (ORDER BY x."createdAt", x."id") AS "batchOrder"
      FROM "ExpertEarnings" x
      WHERE x."expertProfileId" = ${expertProfileId}::uuid
        -- As in every list: a free session's row of nothing is no earning (LISTED_EARNINGS).
        AND x."grossAmountPaise" > 0
        AND (x."status" NOT IN ('PAID', 'REFUNDED')
             -- A refund leaves paidAt as it was, so a refunded row counts from its last write.
             OR CASE WHEN x."status" = 'REFUNDED' OR x."refundedSharePaise" > 0
                     THEN x."updatedAt"
                     ELSE COALESCE(x."paidAt", x."updatedAt") END
                >= ${now}::timestamptz - make_interval(days => ${SCHEDULE_SETTLED_DAYS}::int))
    ) e
    JOIN "Payment" pay                ON pay."id" = e."paymentId"
    LEFT JOIN "Appointment" a         ON a."id" = pay."appointmentId"
    LEFT JOIN "Class" c               ON c."id" = a."classId"
    LEFT JOIN "ClassPlan" cp          ON cp."id" = c."classPlanId"
    LEFT JOIN "Mentorship" m          ON m."id" = a."mentorshipId"
    LEFT JOIN "MentorshipPlan" mp     ON mp."id" = m."mentorshipPlanId"
    LEFT JOIN "Trial" t               ON t."appointmentId" = a."id"
    LEFT JOIN "MentorshipPlan" tp     ON tp."id" = t."mentorshipPlanId"
    LEFT JOIN "Webinar" w             ON w."id" = a."webinarId"
    LEFT JOIN "WebinarPlan" wp        ON wp."id" = w."webinarPlanId"
    LEFT JOIN "Consultation" con      ON con."id" = a."consultationId"
    LEFT JOIN "ConsultationPlan" conp ON conp."id" = con."consultationPlanId"
    LEFT JOIN "DigitalProductPurchase" dpp ON dpp."paymentId" = pay."id"
    LEFT JOIN "DigitalProduct" dp     ON dp."id" = dpp."productId"
    LEFT JOIN "ExpertPayout" po       ON po."id" = e."payoutId"
    -- A READY earning a transient failure released, while that failure's retry can still be minted.
    LEFT JOIN LATERAL (
      SELECT rp."amountPaise" AS "paise"
      FROM "ExpertPayout" rp
      JOIN "PayoutAccount" pa ON pa."id" = rp."payoutAccountId"
      WHERE rp."id" = e."releasedFromPayoutId"
        AND e."status" = 'READY'
        AND e."payoutId" IS NULL
        AND rp."status" IN ('FAILED', 'REVERSED')
        AND rp."processedAt" IS NULL
        AND rp."failureClass" = 'TRANSIENT'
        AND rp."failureCode" IS NOT NULL
        AND rp."providerPayoutId" IS NOT NULL
        AND rp."attempt" < ${MAX_PAYOUT_ATTEMPTS}::int
        AND NOT EXISTS (SELECT 1 FROM "ExpertPayout" s WHERE s."retryOfPayoutId" = rp."id")
        AND pa."isVerified" AND pa."isDefault" AND pa."payoutsFrozenAt" IS NULL
        AND (pa."payoutsAllowedFromAt" IS NULL OR pa."payoutsAllowedFromAt" <= ${now}::timestamptz)
    ) rt ON TRUE
    LEFT JOIN LATERAL (
      SELECT MIN(o."startsAt") AS "startedOn"
      FROM "AppointmentOccurrence" o
      WHERE o."appointmentId" = a."id"
        AND o."deletedAt" IS NULL
        AND o."isTentative" = false
    ) s ON TRUE
    LEFT JOIN LATERAL (
      SELECT TRUE AS "held"
      FROM "EarningsHold" h
      WHERE h."expertEarningsId" = e."id"
        AND h."releasedAt" IS NULL
        AND h."reason" = 'DISPUTE'
      LIMIT 1
    ) dh ON TRUE
    -- When the payment's refunds reached its earnings, against when this earning was paid.
    LEFT JOIN LATERAL (
      SELECT MIN(r."cascadedAt") AS "first", MAX(r."cascadedAt") AS "last"
      FROM "Refund" r
      WHERE r."paymentId" = pay."id"
        AND r."cascadedAt" IS NOT NULL
    ) rf ON TRUE
    -- The reversal rows by the status each one's compare-and-set pinned: PAID means taken back after payout.
    LEFT JOIN LATERAL (
      SELECT COALESCE(SUM(r."amountPaise") FILTER (WHERE r."fromStatus" = 'PAID'), 0)  AS "takenBack",
             COALESCE(SUM(r."amountPaise") FILTER (WHERE r."fromStatus" <> 'PAID'), 0) AS "refundedUnpaid",
             COALESCE(SUM(r."amountPaise"), 0)                                         AS "recorded"
      FROM "ExpertEarningsReversal" r
      WHERE r."expertEarningsId" = e."id"
    ) rv ON TRUE
    -- Practice money from before the go-live moment has no payout day.
    WHERE ${realPaymentSql("pay")}
    GROUP BY 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18`;
  return raw.map((value) => {
    const {
      earningOrders,
      earningNets,
      reversalsRecorded,
      refundedBeforePayoutPaise,
      takenBackAfterPayoutPaise,
      retryPaise,
      ...row
    } = rawRowSchema.parse(value);
    return {
      ...row,
      retryPendingPaise: retryPaise === null ? null : sumPaise(retryPaise),
      sharePaise: sumPaise(row.sharePaise),
      refundedPaise: sumPaise(row.refundedPaise),
      refundedBeforePayoutPaise: reversalsRecorded
        ? sumPaise(refundedBeforePayoutPaise)
        : null,
      takenBackAfterPayoutPaise: reversalsRecorded
        ? sumPaise(takenBackAfterPayoutPaise)
        : null,
      earnings: earningOrders.map((order, i) => ({
        order,
        netPaise: sumPaise(earningNets[i]),
      })),
    };
  });
}
