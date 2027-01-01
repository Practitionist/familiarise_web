/**
 * What an admin's whole-event refund was cleared to send a member who pays their seat whole. A charge paid after that
 * would send more, so its drive sends nothing and leaves the seat to a person.
 */
import { z } from "zod";

import type { Tx } from "@/lib/prisma";
import { rupees } from "./owed-refund-failure";
import { RefundValidationError } from "./refund";

export const MEMBER_REFUND_CLEARED_PREFIX = "member-refund-cleared:";
const clearedSchema = z.object({ clearedPaise: z.number().int() });

/** The refusal of a drive that would send more than was cleared; no retry can succeed. */
export const MEMBER_PAID_SINCE_CLEARED = "MEMBER_PAID_SINCE_CLEARED";

export const clearedMemberCashEvent = (
  marker: { paymentId: string; key: string },
  clearedPaise: number,
) => ({
  category: "PAYMENT" as const,
  severity: "INFO" as const,
  message: `Payment ${marker.paymentId}: ${rupees(clearedPaise)} of its learner's own payment was cleared to go back with the event's refund`,
  context: { paymentId: marker.paymentId, clearedPaise },
  correlationId: `${MEMBER_REFUND_CLEARED_PREFIX}${marker.key}`,
});

/** Refuses a drive of `markerKey` that would send its member more than the run that last stamped it was cleared for. */
export async function assertWithinClearedCash(
  tx: Pick<Tx, "systemEvent">,
  markerKey: string | undefined,
  sendsPaise: number,
): Promise<void> {
  if (!markerKey || sendsPaise <= 0) return;
  const event = await tx.systemEvent.findFirst({
    where: { correlationId: `${MEMBER_REFUND_CLEARED_PREFIX}${markerKey}` },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { context: true },
  });
  const cleared = clearedSchema.safeParse(event?.context);
  if (!cleared.success || sendsPaise <= cleared.data.clearedPaise) return;
  throw new RefundValidationError(
    `The learner paid their charge after this refund was cleared, so it would send ${rupees(sendsPaise)} and ${rupees(cleared.data.clearedPaise)} was cleared. Nothing was sent: refund it by hand.`,
    MEMBER_PAID_SINCE_CLEARED,
  );
}
