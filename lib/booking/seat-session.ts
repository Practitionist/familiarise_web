import type { Prisma } from "@prisma/client";

/**
 * Whether a missed session is owed to a seat: the rule the void settlement
 * applies, shared with the notice that promises its refund.
 */

/** The seat-row times every "joined at" reads: the paid hold's start, or the row's creation on rows older than it. */
export interface SeatTimes {
  createdAt: Date;
  holdStartedAt: Date | null;
}

/**
 * When a seat funded by this payment could first attend: the instant checkout decided its paid hold on, which
 * alone dates it. A row with no stamp falls back to the later of the seat and payment rows' creation.
 */
export function seatJoinedAt(
  seat: SeatTimes,
  payment?: { createdAt: Date } | null,
): Date {
  if (seat.holdStartedAt) return seat.holdStartedAt;
  return new Date(
    Math.max(seat.createdAt.getTime(), payment?.createdAt.getTime() ?? 0),
  );
}

/** {@link seatHeldSession} as a filter on a seat row, for a write that must re-decide it. */
export function seatHeldSessionWhere(session: {
  startsAt: Date;
  ordinal?: number;
}): Prisma.AppointmentParticipantWhereInput {
  const before = { lt: session.startsAt };
  const joinedBefore: Prisma.AppointmentParticipantWhereInput = {
    OR: [
      { holdStartedAt: before },
      {
        holdStartedAt: null,
        createdAt: before,
        OR: [{ paymentId: null }, { payment: { is: { createdAt: before } } }],
      },
    ],
  };
  if (session.ordinal === undefined) return joinedBefore;
  return {
    OR: [
      { sessionsSold: { has: session.ordinal } },
      { AND: [{ sessionsSold: { isEmpty: true } }, joinedBefore] },
    ],
  };
}

/**
 * A seat held a session: a class seat when the sessions it was sold name the
 * session's number; a seat with no list when it joined before the session
 * started. The seats a session's notices, reports and verdict count.
 */
export function seatHeldSession(
  seat: SeatTimes & {
    payment?: { createdAt: Date } | null;
    sessionsSold?: readonly number[];
  },
  session: { startsAt: Date; ordinal?: number },
): boolean {
  if (seat.sessionsSold?.length && session.ordinal !== undefined) {
    return seat.sessionsSold.includes(session.ordinal);
  }
  return session.startsAt > seatJoinedAt(seat, seat.payment);
}

/** The seat fields {@link seatHeldSession} reads, for a reader's `select`. */
export const SEAT_HELD_SESSION_SELECT = {
  createdAt: true,
  holdStartedAt: true,
  sessionsSold: true,
  payment: { select: { createdAt: true } },
} satisfies Prisma.AppointmentParticipantSelect;

/**
 * Only a seat that held the session is owed for it: one that joined after it
 * started is owed nothing, and a paid seat still HELD is a human's call.
 */
export function seatSessionClaim(
  session: { startsAt: Date },
  seat: SeatTimes & { status: string },
  payment: { createdAt: Date },
): "none" | "human" | "refund" {
  if (session.startsAt <= seatJoinedAt(seat, payment)) return "none";
  return seat.status === "HELD" ? "human" : "refund";
}

/** A refund under this session's key that moved, or is moving, money; a FAILED or CANCELLED one moved nothing. */
export function sessionRefundSpent(
  refunds: readonly { dedupeKey: string | null; status: string }[],
  dedupeKey: string,
): boolean {
  return refunds.some(
    (r) =>
      r.dedupeKey === dedupeKey &&
      r.status !== "FAILED" &&
      r.status !== "CANCELLED",
  );
}
