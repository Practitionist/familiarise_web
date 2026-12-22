import type {
  OccurrenceCompletionStatus,
  ParticipantStatus,
} from "@prisma/client";

import { LIVE_PARTICIPANT_STATUSES } from "@/lib/booking/participants";
import { isPaymentEntitled } from "@/lib/payments/utils/refund-balance";
import { isSettledElsewhere } from "@/lib/payments/webhooks/auto-refund-marker";

/** A learner's seat on a group run, as the recording rule reads it. */
export interface RecordingSeat {
  /** The room's own rule (`paidParticipant`) admits this seat. */
  admitted: boolean;
  status: ParticipantStatus;
  paymentId: string | null;
}

/**
 * Recordings follow the same seat rule as the room. A learner whose seat was released keeps those of a run they
 * paid for and kept in part: a succeeded payment not returned in full and not settled elsewhere. The payment of a
 * live seat is the room's to judge. Playback, the library's slots and the recording notices all ask this.
 */
export function holdsRecordingSeat(
  seat: RecordingSeat | undefined,
  payments: readonly (Parameters<typeof isPaymentEntitled>[0] & {
    id: string;
    description: string | null;
  })[],
): boolean {
  if (seat?.admitted) return true;
  const live = seat && LIVE_PARTICIPANT_STATUSES.includes(seat.status);
  return payments.some(
    (payment) =>
      !(live && payment.id === seat.paymentId) &&
      isPaymentEntitled(payment) &&
      !isSettledElsewhere(payment.description),
  );
}

/** Session statuses a slot stands on only when it has no other. */
export const DEAD_SESSION: ReadonlySet<OccurrenceCompletionStatus> = new Set([
  "CANCELLED",
  "RESCHEDULED",
]);

/** The session a slot is dated by: of the sessions sharing its number, in start order, the last live one, so a make-up dates it. */
export function slotSession<
  T extends { completionStatus: OccurrenceCompletionStatus },
>(sessions: readonly T[]): T | undefined {
  return (
    sessions.filter((s) => !DEAD_SESSION.has(s.completionStatus)).at(-1) ??
    sessions.at(-1)
  );
}

/** Whether a slot, its earlier parts included, is hidden from a seat that joined at `joinedAt`. */
export function slotHiddenFrom(
  slot: { startsAt: Date },
  joinedAt: Date,
): boolean {
  return slot.startsAt < joinedAt;
}
