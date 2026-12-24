/** A learner waiting on one of an expert's times. */
import prisma from "../../../lib/prisma";
import { seedLearner } from "./harness";

/** Seeds the wait; the returned read answers its status now. */
export async function seedWaiter(
  expertProfileId: string,
  window: { startsAt: Date; endsAt: Date },
) {
  const learner = await seedLearner();
  const { id } = await prisma.windowBackupInterest.create({
    data: {
      expertProfileId,
      userId: learner.userId,
      windowStart: window.startsAt,
      windowEnd: window.endsAt,
      planKind: "CONSULTATION",
    },
  });
  return async () =>
    (await prisma.windowBackupInterest.findUniqueOrThrow({ where: { id } }))
      .status;
}
