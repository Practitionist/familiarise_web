import type {
  OccurrenceCompletionStatus,
  ParticipantStatus,
} from "@prisma/client";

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
