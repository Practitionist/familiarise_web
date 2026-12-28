/** A capture whose referral step failed: the capture leaves a record of it, and the vest job runs the step again. */
import prisma, { type Tx } from "@/lib/prisma";
import { withSerializableRetry } from "@/lib/db/serializable-retry";
import { resolvePaymentForEarnings } from "@/lib/payments/payouts/earnings-service";
import { recordReferralCapture, REFERRAL_RETRY_SCOPE } from "./capture";

/** Shared by the retry and the ticker's idle probe. */
export const OWED_REFERRAL_CAPTURE_WHERE = {
  scope: REFERRAL_RETRY_SCOPE,
} as const;

/** Runs one owed step as of its capture and removes its record, in one transaction. */
async function retryOne(recordId: string, paymentId: string): Promise<void> {
  await withSerializableRetry(() =>
    prisma.$transaction(
      async (tx: Tx) => {
        const taken = await tx.idempotencyRecord.deleteMany({
          where: { id: recordId },
        });
        if (taken.count === 0) return;
        const payment = await tx.payment.findUnique({
          where: { id: paymentId },
          select: {
            capturedAt: true,
            createdAt: true,
            appointment: { select: { appointmentType: true } },
          },
        });
        if (!payment?.appointment) return;
        const resolved = await resolvePaymentForEarnings(
          { id: paymentId },
          payment.appointment.appointmentType,
          tx,
        );
        if (!resolved?.expertProfileId) return;
        await recordReferralCapture(tx, {
          paymentId,
          expertProfileId: resolved.expertProfileId,
          now: payment.capturedAt ?? payment.createdAt,
        });
      },
      { isolationLevel: "Serializable" },
    ),
  );
}

/**
 * Runs the owed steps, oldest attempt first. One that fails again keeps its record, stamped with this attempt in
 * `lockedUntilAt`, and moves behind the others.
 */
export async function retryOwedReferralCaptures(opts: {
  limit: number;
  outOfTime: () => boolean;
}): Promise<{ retried: number; failures: string[] }> {
  const rows = await prisma.idempotencyRecord.findMany({
    where: OWED_REFERRAL_CAPTURE_WHERE,
    orderBy: [
      { lockedUntilAt: { sort: "asc", nulls: "first" } },
      { id: "asc" },
    ],
    take: opts.limit,
    select: { id: true, key: true },
  });
  let retried = 0;
  const failures: string[] = [];
  for (const row of rows) {
    if (opts.outOfTime()) break;
    try {
      await retryOne(row.id, row.key);
      retried++;
    } catch (error) {
      failures.push(
        `payment ${row.key}: ${error instanceof Error ? error.message : String(error)}`,
      );
      await prisma.idempotencyRecord.updateMany({
        where: { id: row.id },
        data: { lockedUntilAt: new Date() },
      });
    }
  }
  return { retried, failures };
}
