/** The moderation ban on the database tier, through its real door. */
import prisma from "../../../lib/prisma";
import { cancelFutureEngagementsForUser } from "../../../lib/moderation/cancel-user-engagements";
import { retryAutoRefunds } from "../../../scripts/payments/retry-auto-refunds";
import { seedHost } from "./harness";

/** Bans a learner, as an admin; the ban reads the profile ids off the user row, so they are set first. */
export async function banLearner(userId: string) {
  const [consultant, consultee] = await Promise.all([
    prisma.consultantProfile.findFirst({
      where: { userId },
      select: { id: true },
    }),
    prisma.consulteeProfile.findFirst({
      where: { userId },
      select: { id: true },
    }),
  ]);
  await prisma.user.update({
    where: { id: userId },
    data: {
      consultantProfileId: consultant?.id ?? null,
      consulteeProfileId: consultee?.id ?? null,
    },
  });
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
