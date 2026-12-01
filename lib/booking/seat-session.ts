import type { Prisma } from "@prisma/client";

/**
 * Whether a missed session is owed to a seat: the rule the void settlement
 * applies, shared with the notice that promises its refund.
 */

/**
 * When a seat funded by this payment could first attend: the later of the two rows.
 * Checkout writes both when it takes the hold, so a payment arriving later inside it changes nothing.
 */
export function seatJoinedAt(
  seat: { createdAt: Date },
  payment?: { createdAt: Date } | null,
): Date {
  return new Date(
    Math.max(seat.createdAt.getTime(), payment?.createdAt.getTime() ?? 0),
  );
}

/** `seatHeldSession` as a filter on a seat row, for a write that must re-decide it. */
export function seatHeldSessionWhere(session: {
  startsAt: Date;
}): Prisma.AppointmentParticipantWhereInput {
  return { createdAt: { lt: session.startsAt } };
}

/** A seat held a session when it existed before the session started: the seats a session's notices, reports and verdict count. */
export function seatHeldSession(
  seat: { createdAt: Date },
  session: { startsAt: Date },
): boolean {
  return session.startsAt > seatJoinedAt(seat);
}

/**
 * Only a seat that held the session is owed for it: one that joined after it
 * started is owed nothing, and a paid seat still HELD is a human's call.
 */
export function seatSessionClaim(
  session: { startsAt: Date },
  seat: { createdAt: Date; status: string },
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
