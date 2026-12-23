import { TrialStatus } from "@prisma/client";

import { transitionTrial } from "@/lib/booking/transitions";
import { IllegalTransitionError } from "@/lib/enterprise/transitions";
import type { Tx } from "@/lib/prisma";

/** Cancels a trial that did not take place so the pair is free for a new request; an already-ended trial is left alone. */
export async function freeTrialPair(
  tx: Pick<Tx, "trial" | "bookingStatusHistory">,
  trialId: string,
  reason: string,
): Promise<boolean> {
  try {
    // COMPLETED → CANCELLED is this door's own edge; the shared map keeps the route's set.
    await transitionTrial(tx, {
      where: { id: trialId },
      to: TrialStatus.CANCELLED,
      fromIn: [TrialStatus.SCHEDULED, TrialStatus.COMPLETED],
      data: { pendingPaymentUrl: null },
      reason,
    });
    return true;
  } catch (error) {
    if (error instanceof IllegalTransitionError) return false;
    throw error;
  }
}
