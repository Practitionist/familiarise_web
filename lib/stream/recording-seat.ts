import type { ParticipantStatus } from "@prisma/client";

import { isPaymentEntitled } from "@/lib/payments/utils/refund-balance";

/** Seat statuses that open a group run's recordings by themselves. */
export const ENTITLED_SEAT = [
  "CONFIRMED",
  "ATTENDED",
] as const satisfies readonly ParticipantStatus[];

/**
 * Whether a learner's seat on a group run, or one of their own succeeded payments for it,
 * opens its recordings. Playback and the recording notices both ask this, so a seat still in checkout gets neither.
 */
export function holdsRecordingSeat(
  seatStatus: ParticipantStatus | undefined,
  payments: readonly Parameters<typeof isPaymentEntitled>[0][],
): boolean {
  return (
    ENTITLED_SEAT.some((status) => status === seatStatus) ||
    payments.some(isPaymentEntitled)
  );
}
