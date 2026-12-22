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

/** The session a held-seat test judges: a class session's number decides it; any other session, its start. */
export interface HeldSessionOf {
  startsAt: Date;
  ordinal?: number;
  isClass?: boolean;
}

/** {@link seatHeldSession} as a filter on a seat row, for a write that must re-decide it. */
export function seatHeldSessionWhere(
  session: HeldSessionOf,
): Prisma.AppointmentParticipantWhereInput {
  if (session.isClass && session.ordinal !== undefined) {
    return { sessionsSold: { has: session.ordinal } };
  }
  const before = { lt: session.startsAt };
  return {
    OR: [
      { holdStartedAt: before },
      {
        holdStartedAt: null,
        createdAt: before,
        OR: [{ paymentId: null }, { payment: { is: { createdAt: before } } }],
      },
    ],
  };
}

/**
 * A seat held a session: a class seat when its stored list names the
 * session's number, so a class seat with no list holds none; any other seat
 * when it joined before the session started. A class session read without its
 * number falls back to the join time.
 */
export function seatHeldSession(
  seat: SeatTimes & {
    payment?: { createdAt: Date } | null;
    sessionsSold?: readonly number[];
  },
  session: HeldSessionOf,
): boolean {
  if (session.isClass && session.ordinal !== undefined) {
    return (seat.sessionsSold ?? []).includes(session.ordinal);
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

/** A seat's payment that a missed session's unit is owed to: paid in money, or a list price paid in referral credit. */
export const PAID_SEAT_PAYMENT_WHERE = {
  paymentStatus: "SUCCEEDED",
  deletedAt: null,
  OR: [
    { amountPaise: { gt: 0 } },
    {
      paymentIntent: { startsWith: "free_" },
      originalAmountPaise: { gt: 0 },
    },
  ],
} satisfies Prisma.PaymentWhereInput;

/**
 * Only a seat that held the session is owed for it ({@link seatHeldSession}),
 * and a paid seat still HELD is a human's call.
 */
export function seatSessionClaim(
  session: HeldSessionOf,
  seat: SeatTimes & { status: string; sessionsSold?: readonly number[] },
  payment: { createdAt: Date },
): "none" | "human" | "refund" {
  if (!seatHeldSession({ ...seat, payment }, session)) return "none";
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
