/**
 * A learner who bought before the host moved one session may take that
 * session's share back until it starts, and keeps the seat. Only that share:
 * the class stays on its normal leave terms. The refund carries the session's
 * own key, so a later cancel, make-up, settlement or class cancel never
 * returns the session number again.
 */
import type { Prisma } from "@prisma/client";

import prisma, { type PrismaLike } from "@/lib/prisma";
import { BOOKING_FROZEN_DISPUTE_WHERE } from "@/lib/payments/dispute-status";
import { isFreeCreditIntent } from "@/lib/payments/funding-rail";
import {
  REFUNDABLE_BALANCE_SELECT,
  refundableBalancePaise,
} from "@/lib/payments/refundable-balance";
import { withAppointmentLock } from "@/utils/appointmentlock";
import { BookingRuleError } from "./booking-rule-error";
import { MOVABLE_SESSION_WHERE } from "./class-move";
import { refundPaidForPaise, sessionPrices } from "./class-series";
import {
  creditSessionQueued,
  queueCreditSessionTx,
} from "./credit-session-item";
import { seatCarriesMoney } from "./pending-void-gate";
import { seatJoinedAt } from "./seat-session";
import {
  occurrenceRefundKey,
  readSeatOrder,
  refundSeatSession,
  SEATED,
} from "./seat-session-refund";
import { readSessionMoves } from "./session-move-record";
import {
  paidSessionPart,
  paymentReturnsSession,
  sessionKeyOccurrence,
  sessionOutstandingPaise,
  SESSION_RETURNS_SELECT,
} from "./session-number-refunds";

export interface MovedSession {
  occurrenceId: string;
  /** The session's stored number, which the move keeps. */
  ordinal: number;
  movedFrom: Date;
  /** The viewer's own share of it; null when there is nothing they may take. */
  share: {
    /** In paise; 0 for a seat paid in credit, whose credit a person returns. */
    amountPaise: number;
    credit: boolean;
    /** Null while it may be taken; else where its refund stands. A credit a person returns reads owed. */
    taken: "refunded" | "pending" | "owed" | null;
  } | null;
}

/** What a payment got back and still holds, as the offer, the door and the move's notice all read it. */
const SHARE_MONEY_SELECT = {
  ...SESSION_RETURNS_SELECT,
  disputes: REFUNDABLE_BALANCE_SELECT.disputes,
  refunds: {
    ...SESSION_RETURNS_SELECT.refunds,
    select: { ...SESSION_RETURNS_SELECT.refunds.select, status: true },
  },
} satisfies Prisma.PaymentSelect;

/** Of these payments, those a bank dispute keeps frozen. */
async function frozenPayments(
  db: Pick<PrismaLike, "dispute">,
  paymentIds: readonly string[],
): Promise<Set<string>> {
  if (paymentIds.length === 0) return new Set();
  const disputes = await db.dispute.findMany({
    where: {
      paymentId: { in: [...paymentIds] },
      ...BOOKING_FROZEN_DISPUTE_WHERE,
    },
    select: { paymentId: true },
  });
  return new Set(disputes.map((d) => d.paymentId));
}

/** What one session's share can still return: what it still owes, within what the payment holds; nothing under a dispute. */
const openSharePaise = (
  session: Omit<Parameters<typeof sessionOutstandingPaise>[0], "payment"> & {
    payment: Parameters<typeof sessionOutstandingPaise>[0]["payment"] &
      Parameters<typeof refundableBalancePaise>[1];
  },
  frozen: ReadonlySet<string>,
): number => {
  const { payment } = session;
  return frozen.has(payment.id)
    ? 0
    : Math.min(
        sessionOutstandingPaise(session),
        refundableBalancePaise(Number(payment.amountPaise), payment),
      );
};

/** The class's live sessions the host moved one by one, with no seat's money. */
export async function readMovedSessions(
  db: Pick<PrismaLike, "appointmentOccurrence" | "bookingStatusHistory">,
  appointmentId: string,
) {
  const rows = await db.appointmentOccurrence.findMany({
    where: { appointmentId, ...MOVABLE_SESSION_WHERE },
    select: { id: true, ordinal: true, startsAt: true },
  });
  const moves = await readSessionMoves(
    db,
    rows.map((row) => row.id),
  );
  return rows.flatMap((row) => {
    const move = moves.get(row.id);
    return move ? [{ ...row, movedFrom: move.from, movedAt: move.at }] : [];
  });
}

type SeatOrder = Awaited<ReturnType<typeof readSeatOrder>>;

/** The sessions moved after this seat was bought, each with the share it may still take or already took. */
export async function readSeatMovedSessions(
  db: PrismaLike,
  appointmentId: string,
  { seat, payment }: SeatOrder,
): Promise<MovedSession[]> {
  if (!seat) return [];
  const joinedAt = seatJoinedAt(seat, payment);
  const moved = (await readMovedSessions(db, appointmentId)).filter(
    (session) => session.movedAt > joinedAt,
  );
  const plain = ({
    id,
    ordinal,
    movedFrom,
  }: (typeof moved)[number]): MovedSession => ({
    occurrenceId: id,
    ordinal,
    movedFrom,
    share: null,
  });
  if (
    moved.length === 0 ||
    !payment ||
    !seatCarriesMoney(payment) ||
    seat.sessionsSold.length === 0
  ) {
    return moved.map(plain);
  }
  const { sessionsSold } = seat;
  // Every sold number's, not the moved ones' alone: what the others got back decides a share's last paise.
  const carriers = await db.appointmentOccurrence.findMany({
    where: { appointmentId, ordinal: { in: sessionsSold } },
    select: { id: true, ordinal: true },
  });
  const money = await db.payment.findUnique({
    where: { id: payment.id },
    select: SHARE_MONEY_SELECT,
  });
  if (!money) return moved.map(plain);
  const credit = isFreeCreditIntent(payment.paymentIntent);
  const frozen = await frozenPayments(db, [payment.id]);
  const paid = { ...money, id: payment.id, amountPaise: payment.amountPaise };
  const prices = sessionPrices(payment.amountPaise, sessionsSold);
  // What was really sent; an owed refund not sent yet reads as the session's price.
  const returned = (ordinal: number, ids: readonly string[]) => {
    const sent = money.refunds
      .map((refund) => ({
        status: refund.status,
        paise: refundPaidForPaise(refund, payment.id, (key) =>
          ids.includes(sessionKeyOccurrence(key, payment.id) ?? ""),
        ),
      }))
      .filter((refund) => refund.paise > 0);
    const settled = sent.every((refund) => refund.status === "SUCCEEDED");
    const sentState = settled ? ("refunded" as const) : ("pending" as const);
    return {
      amountPaise:
        sent.reduce((sum, refund) => sum + refund.paise, 0) ||
        (prices.get(ordinal) ?? 0),
      taken: sent.length > 0 ? sentState : ("owed" as const),
    };
  };
  const now = new Date();
  const sessions: MovedSession[] = [];
  for (const session of moved) {
    const ids = carriers
      .filter((c) => c.ordinal === session.ordinal)
      .map((c) => c.id);
    const settled = credit
      ? await creditSessionQueued(db, payment.id, ids)
      : paymentReturnsSession(paid, new Set(ids));
    const openPaise = credit
      ? 0
      : openSharePaise(
          { payment: paid, sessionsSold, ordinal: session.ordinal, carriers },
          frozen,
        );
    const open =
      !settled &&
      session.startsAt > now &&
      sessionsSold.includes(session.ordinal) &&
      (credit || openPaise > 0);
    // A part a person returned is told once the rest can no longer be taken.
    const taken = settled || (!open && paidSessionPart(paid, new Set(ids)));
    sessions.push({
      ...plain(session),
      share:
        taken || open
          ? {
              credit,
              ...(taken
                ? returned(session.ordinal, ids)
                : { amountPaise: openPaise, taken: null }),
            }
          : null,
    });
  }
  return sessions;
}

/** The seat holders who may take a share of at least one of these sessions back, for the move's own notice. */
export async function seatsWithShareIn(
  db: Pick<
    PrismaLike,
    "appointmentOccurrence" | "appointmentParticipant" | "dispute" | "payment"
  >,
  appointmentId: string,
  occurrenceIds: readonly string[],
): Promise<Set<string>> {
  const sessions = await db.appointmentOccurrence.findMany({
    where: { id: { in: [...occurrenceIds] } },
    select: { ordinal: true },
  });
  const seats = await db.appointmentParticipant.findMany({
    where: {
      appointmentId,
      ...SEATED,
    },
    select: { userId: true, paymentId: true, sessionsSold: true },
  });
  const payments = await db.payment.findMany({
    where: { appointmentId, paymentStatus: "SUCCEEDED", deletedAt: null },
    select: {
      id: true,
      userId: true,
      paymentIntent: true,
      amountPaise: true,
      originalAmountPaise: true,
      ...SHARE_MONEY_SELECT,
    },
  });
  const carriers = await db.appointmentOccurrence.findMany({
    where: { appointmentId },
    select: { id: true, ordinal: true },
  });
  const frozen = await frozenPayments(
    db,
    payments.map((p) => p.id),
  );
  const mayTake = (seat: (typeof seats)[number]) => {
    const payment = payments.find((p) =>
      seat.paymentId ? p.id === seat.paymentId : p.userId === seat.userId,
    );
    if (!payment || !seatCarriesMoney(payment)) return false;
    const held = sessions.filter((s) => seat.sessionsSold.includes(s.ordinal));
    // A person returns a credit, whatever the payment holds.
    if (isFreeCreditIntent(payment.paymentIntent)) return held.length > 0;
    return held.some(
      ({ ordinal }) =>
        openSharePaise(
          { payment, sessionsSold: seat.sessionsSold, ordinal, carriers },
          frozen,
        ) > 0,
    );
  };
  return new Set(seats.filter(mayTake).map((seat) => seat.userId));
}

const unavailable = (message: string) =>
  new BookingRuleError("MOVED_SHARE_UNAVAILABLE", message);

/** Gives one moved session up for the share its dialog showed; a repeat answers the first refund. */
export async function giveUpMovedSession(args: {
  appointmentId: string;
  occurrenceId: string;
  userId: string;
  shown: { amountPaise: number; credit: boolean };
}) {
  const { appointmentId, occurrenceId, userId, shown } = args;
  // The lock a cancel, a move and the skip of a make-up take, so the session cannot change under the refund.
  return withAppointmentLock(appointmentId, async () => {
    const order = await readSeatOrder(prisma, appointmentId, userId);
    const { seat, payment } = order;
    const sessions = await readSeatMovedSessions(prisma, appointmentId, order);
    const session = sessions.find((s) => s.occurrenceId === occurrenceId);
    const share = session?.share;
    if (!session || !share || !seat || !payment) {
      throw unavailable(
        "This session's share can't be taken back. It may have started, or it was not part of your seat when it moved.",
      );
    }
    const dedupeKey = occurrenceRefundKey(occurrenceId, payment.id);
    const credited = {
      refundId: null,
      amountRefundedPaise: 0,
      rail: "CREDITS" as const,
      status: "PENDING" as const,
    };
    if (share.taken) {
      if (share.credit) return credited;
      const refund = await prisma.refund.findUnique({
        where: { dedupeKey },
        select: { id: true, amountPaise: true, status: true },
      });
      if (!refund)
        throw unavailable("This session's share is already being returned.");
      return {
        refundId: refund.id,
        amountRefundedPaise: Number(refund.amountPaise),
        status: refund.status,
      };
    }
    if (
      share.credit !== shown.credit ||
      share.amountPaise !== shown.amountPaise
    ) {
      throw new BookingRuleError(
        "MOVED_SHARE_CHANGED",
        "The amount for this session has changed since you saw it. Check it and confirm again.",
      );
    }
    if (share.credit) {
      const { ordinal } = session;
      await prisma.$transaction((tx) =>
        queueCreditSessionTx(tx, {
          appointmentId,
          occurrenceId,
          ordinal,
          payment,
          seat: {
            joinedAt: seatJoinedAt(seat, payment),
            sessionsSold: seat.sessionsSold,
          },
          cause: `session ${ordinal} given up after the host moved it`,
        }),
      );
      return credited;
    }
    return refundSeatSession({
      payment,
      dedupeKey,
      amountPaise: share.amountPaise,
      reason: `class session ${occurrenceId} given up — the host moved it`,
      initiatedByUserId: userId,
      refusal: "MOVED_SHARE_UNAVAILABLE",
    });
  });
}
