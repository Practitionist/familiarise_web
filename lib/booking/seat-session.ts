import { PAID_BY_MEMBER_WHERE } from "@/lib/payments/billing/paid-by-member";
import type { Prisma } from "@prisma/client";

import { isFreeCreditIntent } from "@/lib/payments/funding-rail";
import type { PrismaLike } from "@/lib/prisma";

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

/** A seat's payment that a missed session's unit is owed to: paid in money by whoever pays for it, or a list price paid in referral credit. */
export const PAID_SEAT_PAYMENT_WHERE = {
  paymentStatus: "SUCCEEDED",
  deletedAt: null,
  OR: [
    { amountPaise: { gt: 0 } },
    {
      paymentIntent: { startsWith: "free_" },
      originalAmountPaise: { gt: 0 },
    },
    PAID_BY_MEMBER_WHERE,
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

/** A paid order's live seat, as the missed-session settlement reads it. */
const PAID_SEAT_SELECT = {
  id: true,
  userId: true,
  paymentId: true,
  status: true,
  createdAt: true,
  holdStartedAt: true,
  sessionsSold: true,
} satisfies Prisma.AppointmentParticipantSelect;
type PaidSeat = Prisma.AppointmentParticipantGetPayload<{
  select: typeof PAID_SEAT_SELECT;
}>;

/**
 * The live seat each paid order funds, by payment id. A seat linked to another order (a re-bought
 * seat reuses its row) is not this one's; an older seat with no link is its user's.
 */
export async function seatsOfPayments(
  db: Pick<PrismaLike, "appointmentParticipant">,
  appointmentId: string,
  payments: readonly { id: string; userId: string }[],
): Promise<Map<string, PaidSeat>> {
  const seats = await db.appointmentParticipant.findMany({
    where: {
      appointmentId,
      userId: { in: payments.map((payment) => payment.userId) },
      status: { in: ["HELD", "CONFIRMED", "ATTENDED"] },
    },
    select: PAID_SEAT_SELECT,
  });
  const byUser = new Map(seats.map((seat) => [seat.userId, seat]));
  return new Map(
    payments.flatMap((payment) => {
      const seat = byUser.get(payment.userId);
      return seat && (seat.paymentId === null || seat.paymentId === payment.id)
        ? [[payment.id, seat] as const]
        : [];
    }),
  );
}

/**
 * What a paid order's seat is owed for a missed session: `none`; `unknown` for a class seat with no
 * stored list, never guessed; `credit`, a partial credit return a person decides; `human` while HELD; or `refund`.
 */
export function missedSessionClaim(
  session: HeldSessionOf,
  seat: Pick<
    PaidSeat,
    "status" | "createdAt" | "holdStartedAt" | "sessionsSold"
  >,
  payment: { createdAt: Date; paymentIntent: string },
): "none" | "unknown" | "credit" | "human" | "refund" {
  if (session.isClass && seat.sessionsSold.length === 0) return "unknown";
  const claim = seatSessionClaim(session, seat, payment);
  // Credits restore whole or not at all, so a missed session is a partial return for a person.
  return claim !== "none" && isFreeCreditIntent(payment.paymentIntent)
    ? "credit"
    : claim;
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
