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
 * When a seat funded by this payment could first attend: the later of the paid hold's start and the payment row.
 * A seat bought again after its first hold lapsed is dated from the new hold; its first attempt's createdAt is kept.
 */
export function seatJoinedAt(
  seat: SeatTimes,
  payment?: { createdAt: Date } | null,
): Date {
  const heldAt = seat.holdStartedAt ?? seat.createdAt;
  return new Date(
    Math.max(heldAt.getTime(), payment?.createdAt.getTime() ?? 0),
  );
}

/** {@link seatHeldSession} as a filter on a seat row, for a write that must re-decide it. */
export function seatHeldSessionWhere(session: {
  startsAt: Date;
}): Prisma.AppointmentParticipantWhereInput {
  const before = { lt: session.startsAt };
  return {
    AND: [
      {
        OR: [
          { holdStartedAt: before },
          { holdStartedAt: null, createdAt: before },
        ],
      },
      { OR: [{ paymentId: null }, { payment: { is: { createdAt: before } } }] },
    ],
  };
}

/** A seat held a session when it joined before the session started: the seats a session's notices, reports and verdict count. */
export function seatHeldSession(
  seat: SeatTimes & { payment?: { createdAt: Date } | null },
  session: { startsAt: Date },
): boolean {
  return session.startsAt > seatJoinedAt(seat, seat.payment);
}

/** The seat fields {@link seatHeldSession} reads, for a reader's `select`. */
export const SEAT_HELD_SESSION_SELECT = {
  createdAt: true,
  holdStartedAt: true,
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
