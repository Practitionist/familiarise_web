import type { Tx } from "@/lib/prisma";
import { ERASED_SUPPORT_TEXT } from "@/lib/support/erasure";

/**
 * In the scrub transaction: the rows that cascade with the account or a profile and describe the
 * person. The row they hang off usually stays, so nothing else would remove them. Certificates go
 * with their files in `scrubProfileFilesTx`.
 */
export async function scrubProfileRecordsTx(
  tx: Tx,
  userId: string,
): Promise<void> {
  await tx.workExperience.deleteMany({ where: { userId } });
  await tx.education.deleteMany({ where: { userId } });
  await tx.achievement.deleteMany({ where: { expertProfile: { userId } } });
  await tx.onboardingDraft.deleteMany({ where: { userId } });
  // The decision and its dates stay; what was written about the person goes.
  await tx.expertProfileVerification.updateMany({
    where: { expertProfile: { userId } },
    data: {
      notes: null,
      reviewNotes: null,
      rejectionReason: null,
      feedbackDetails: null,
    },
  });
  await tx.platformFeedback.updateMany({
    where: { userId },
    data: { title: ERASED_SUPPORT_TEXT, description: ERASED_SUPPORT_TEXT },
  });
  await tx.staffProfile.updateMany({
    where: { userId },
    data: { department: null, position: null },
  });
  await tx.adminProfile.updateMany({
    where: { userId },
    data: { notes: null },
  });
}
