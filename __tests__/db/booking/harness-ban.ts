/** The moderation ban on the database tier, through its real door. */
import prisma from "../../../lib/prisma";
import { cancelFutureEngagementsForUser } from "../../../lib/moderation/cancel-user-engagements";
import { retryAutoRefunds } from "../../../scripts/payments/retry-auto-refunds";
import { seedHost } from "./harness";

/** Bans a learner, as an admin; the ban reads the profile ids from the profile rows. */
export async function banLearner(userId: string) {
  const admin = await seedHost();
  return cancelFutureEngagementsForUser(userId, {
    initiatedByUserId: admin.userId,
  });
}

/** The sweep's grace has passed for the payment's marker, and the sweep runs. */
export async function sweepOwed(paymentId: string): Promise<void> {
  await prisma.payment.updateMany({
    where: { id: paymentId, refundOwedKey: { not: null } },
    data: { refundOwedAt: new Date(Date.now() - 20 * 60_000) },
  });
  await retryAutoRefunds({ limit: 50 });
}
