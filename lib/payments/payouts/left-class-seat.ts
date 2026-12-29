/** Which class seats have a learner no more. The dating and the release gate both read it, so it imports neither. */
import type { Prisma } from "@prisma/client";

export const LIVE_SEAT = ["CONFIRMED", "ATTENDED", "HELD"] as const;

/** No learner sits in the seat this payment bought: they left, were removed or banned, or lost it with a dispute. */
export const SEAT_WITHOUT_LEARNER = {
  appointmentParticipants: {
    none: { role: "LEARNER", status: { in: [...LIVE_SEAT] } },
  },
} satisfies Prisma.PaymentWhereInput;

/**
 * A class seat paid per session whose learner is gone: no later session is theirs, so the organisation's share of it
 * waits for its own date only. A session of theirs that waits for its verdict or refund keeps that date away.
 */
export const LEFT_CLASS_SEAT = {
  ...SEAT_WITHOUT_LEARNER,
  appointment: { classId: { not: null } },
  earnings: { some: { cycleOrdinal: { not: null } } },
} satisfies Prisma.PaymentWhereInput;
