import { TrialStatus } from "@prisma/client";
import { transitionTrial } from "@/lib/booking/transitions";
import { IllegalTransitionError } from "@/lib/enterprise/transitions";
import type { Tx } from "@/lib/prisma";

/** A plan paid this long after the trial ended is not its conversion. */
export const TRIAL_CONVERSION_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * A completed trial converts when a mentorship to any plan of the same
 * expert is PAID within 30 days of the trial's completion: at capture, or at a
 * checkout that settles with no gateway. Never at checkout start, so an
 * abandoned checkout leaves the trial COMPLETED. CAS on COMPLETED → CONVERTED;
 * losing it never fails the capture.
 */
export async function convertCompletedTrial(
  tx: Tx,
  mentorshipId: string,
  now: Date = new Date(),
): Promise<string | null> {
  const mentorship = await tx.mentorship.findUnique({
    where: { id: mentorshipId },
    select: {
      requestedById: true,
      mentorshipPlan: { select: { expertProfileId: true } },
      appointment: {
        select: {
          payments: {
            where: { paymentStatus: "SUCCEEDED", deletedAt: null },
            orderBy: { createdAt: "asc" },
            take: 1,
            select: { capturedAt: true },
          },
        },
      },
    },
  });
  if (!mentorship?.mentorshipPlan) return null;
  // Judged at the capture, not when a reconcile sweep got round to it.
  const paidAt = mentorship.appointment?.payments[0]?.capturedAt ?? now;
  const trial = await tx.trial.findFirst({
    where: {
      learnerProfileId: mentorship.requestedById,
      expertProfileId: mentorship.mentorshipPlan.expertProfileId,
      status: TrialStatus.COMPLETED,
      convertedToMentorshipId: null,
      // A trial completed after the payment did not lead to it.
      completedAt: {
        gte: new Date(paidAt.getTime() - TRIAL_CONVERSION_WINDOW_MS),
        lte: paidAt,
      },
    },
    // The pair index allows one COMPLETED trial; the order only makes the read explicit.
    orderBy: { completedAt: "desc" },
    select: { id: true },
  });
  if (!trial) return null;
  try {
    await transitionTrial(tx, {
      where: { id: trial.id },
      to: TrialStatus.CONVERTED,
      data: { convertedToMentorshipId: mentorshipId },
    });
  } catch (err) {
    if (err instanceof IllegalTransitionError) return null;
    throw err;
  }
  console.log(
    JSON.stringify({
      event: "trial_converted",
      trialId: trial.id,
      mentorshipId,
      timestamp: new Date().toISOString(),
    }),
  );
  return trial.id;
}
