/** Tells people, once a month, what referral credit ends before the month after next. */
import { z } from "zod";

import {
  addIstDays,
  istMonthKey,
  istMonthStart,
  nextMonthStart,
} from "@/lib/compliance/ist-period";
import { goHref } from "@/lib/dashboard/go";
import { claimAndStagePrepared } from "@/lib/email/senders/shared";
import { prepareReferralBonusEmail } from "@/lib/email/senders/money";
import { flushNotificationsAfter } from "@/lib/novu/stage-then-attempt";
import { createRunFailureReporter } from "@/lib/observability/run-failures";
import prisma from "@/lib/prisma";
import { getAppUrl } from "@/lib/url";

const SCOPE = "referral.credit-expiring";
/** Longer than the month a claim stands for. */
const CLAIM_TTL_MS = 45 * 24 * 60 * 60 * 1000;
/** A credit that ends sooner than this was announced by the month before. */
const NOTICE_DAYS = 7;
const PEOPLE_PER_RUN = 100;
const RUN_DEADLINE_MS = 5_000;

const dueSchema = z.array(
  z.object({
    userId: z.string(),
    paise: z.bigint().transform(Number),
    first: z.date(),
  }),
);

/**
 * One email for each person whose spendable credit ends between the 8th of this month and the 8th of the next. The job
 * runs on the 1st, so nobody hears less than a week ahead. The claim makes a repeated run send nothing.
 */
export async function warnOfExpiringCredit(now: Date): Promise<number> {
  const month = istMonthKey(now);
  // Fixed days of the month, not of the run, so that two months leave no gap.
  const from = addIstDays(istMonthStart(month), NOTICE_DAYS);
  const until = addIstDays(nextMonthStart(now), NOTICE_DAYS);
  const due = dueSchema.parse(
    await prisma.$queryRaw`
      SELECT c."userId", sum(c."remainingAmountPaise")::bigint AS "paise",
        min(c."expiresAt") AS "first"
      FROM "ReferralCredit" c
      WHERE c."state" = 'VESTED' AND c."remainingAmountPaise" > 0
        AND c."expiresAt" >= ${from > now ? from : now} AND c."expiresAt" < ${until}
        AND NOT EXISTS (
          SELECT 1 FROM "IdempotencyRecord" r
          WHERE r."scope" = ${SCOPE} AND r."key" = c."userId"::text || ':' || ${month})
      GROUP BY c."userId"
      ORDER BY min(c."expiresAt"), c."userId"
      LIMIT ${PEOPLE_PER_RUN}`,
  );
  const started = Date.now();
  const failures = createRunFailureReporter("referrals");
  let warned = 0;
  for (const { userId, paise, first } of due) {
    if (Date.now() - started > RUN_DEADLINE_MS) break;
    try {
      const { prepared } = await prepareReferralBonusEmail({
        kind: "CREDIT_EXPIRING",
        userId,
        amountPaise: paise,
        expiresAt: first,
        month,
        currency: "INR",
        dashboardUrl: `${getAppUrl()}${goHref("client", "payments")}`,
      });
      const list = await prisma.$transaction((tx) =>
        claimAndStagePrepared(
          tx,
          { scope: SCOPE, key: (id) => `${id}:${month}`, ttlMs: CLAIM_TTL_MS },
          [{ userId, prepared }],
        ),
      );
      if (list.length === 0) continue;
      warned++;
      await flushNotificationsAfter(
        { emails: [{ list, emailType: "REFERRAL_CREDIT_EXPIRING" }] },
        "referral.credit_expiring",
      );
    } catch (error) {
      failures.add("credit-expiring", error, { userId });
    }
  }
  failures.flush();
  return warned;
}
