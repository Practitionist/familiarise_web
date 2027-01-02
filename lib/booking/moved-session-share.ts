/**
 * A learner who bought before the host moved one session may take that
 * session's share back until it starts, and keeps the seat. A session the host
 * added at a time they were already busy, or on a day the class had not promised,
 * may be given back for 48 hours. Only that share:
 * the class stays on its normal leave terms. The refund carries the session's
 * own key, so a later cancel, make-up, settlement or class cancel never
 * returns the session number again.
 */
import type { Prisma } from "@prisma/client";

import {
  recordedOn,
  refundPricePaise,
} from "@/lib/payments/billing/member-paid-record";
import {
  answeredRefund,
  atSessionPrice,
  memberPartOfPrice,
} from "@/lib/payments/billing/paid-by-member";
import prisma, { type PrismaLike } from "@/lib/prisma";
import { BOOKING_FROZEN_DISPUTE_WHERE } from "@/lib/payments/dispute-status";
import {
  isFreeCreditIntent,
  isInternalFundedIntent,
} from "@/lib/payments/funding-rail";
import {
  REFUNDABLE_BALANCE_SELECT,
  refundableBalancePaise,
} from "@/lib/payments/refundable-balance";
import { withAppointmentLock } from "@/utils/appointmentlock";
import { BookingRuleError } from "./booking-rule-error";
import { MOVABLE_SESSION_WHERE } from "./class-move";
import { attendeeClashes } from "./retime-leave";
import { GIVE_BACK_MS, readSessionAdds } from "./session-add-record";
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
    /** What comes back to them, in paise; 0 for a seat paid in credit, whose credit a person returns. */
    amountPaise: number;
    /** What of their own charge for the seat, not paid yet, is cancelled instead. */
    cancelledPaise?: number;
    credit: boolean;
    /** Set when the money goes back to the organisation that paid for the seat, not to the learner. */
    toOrganisation?: true;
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
  return new Set(disputes.flatMap((d) => d.paymentId ?? []));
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
/** A share with the part of the session's price it is, which the refund is made of. */
type SizedShare = NonNullable<MovedSession["share"]> & { pricePaise: number };
type SizedSession<S> = Omit<S, "share"> & { share: SizedShare | null };
/** What the learner is shown of a share. */
const shownShare = <S extends { share: SizedShare | null }>(session: S) => {
  if (!session.share) return { ...session, share: null };
  const { pricePaise: _internal, ...share } = session.share;
  return { ...session, share };
};

/** A member's own refund is on its way after the booking's row says it was made. */
const memberRefundWaits = async (
  db: Pick<PrismaLike, "payment">,
  payment: NonNullable<SeatOrder["payment"]>,
): Promise<boolean> =>
  !!payment.paidByMember &&
  (await db.payment.count({
    where: {
      parentPaymentId: payment.id,
      OR: [
        { refundOwedKey: { not: null } },
        { refunds: { some: { status: "PENDING" } } },
      ],
    },
  })) > 0;

/** An organisation paid for the whole seat, so its money goes back there. */
const organisationPaid = (
  payment: NonNullable<SeatOrder["payment"]>,
): boolean =>
  !payment.paidByMember && isInternalFundedIntent(payment.paymentIntent);

/** The share of each of these sessions this seat may take now or already took; one absent has none. `offered` is the door's own rule. */
async function seatShares<
  T extends { id: string; ordinal: number; startsAt: Date },
>(
  db: PrismaLike,
  appointmentId: string,
  { seat, payment }: SeatOrder,
  wanted: readonly T[],
  offered: (session: T) => boolean,
): Promise<Map<string, SizedShare>> {
  const shares = new Map<string, SizedShare>();
  if (
    !seat ||
    wanted.length === 0 ||
    !payment ||
    !seatCarriesMoney(payment) ||
    seat.sessionsSold.length === 0
  ) {
    return shares;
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
  if (!money) return shares;
  const credit = isFreeCreditIntent(payment.paymentIntent);
  const frozen = await frozenPayments(db, [payment.id]);
  const paid = {
    ...money,
    id: payment.id,
    amountPaise: payment.amountPaise,
    refunds: money.refunds.map((refund) => ({
      ...refund,
      amountPaise: refundPricePaise(refund),
    })),
  };
  const byMember = payment.paidByMember;
  const toOrganisation = organisationPaid(payment);
  /** A part of the price in the money of whoever paid it. */
  const inTheirMoney = (pricePaise: number) => {
    if (!byMember) return { amountPaise: pricePaise };
    const part = memberPartOfPrice(byMember, pricePaise);
    return {
      amountPaise: part.refundPaise,
      ...(part.cancelledPaise > 0 && { cancelledPaise: part.cancelledPaise }),
    };
  };
  const isWaiting = await memberRefundWaits(db, payment);
  const prices = sessionPrices(payment.amountPaise, sessionsSold);
  // What was really sent; an owed refund not sent yet reads as the session's price.
  const returned = (ordinal: number, ids: readonly string[]) => {
    const sent = money.refunds
      .map((refund) => ({
        status: refund.status,
        sent: recordedOn(refund.metadata),
        paise: refundPaidForPaise(refund, payment.id, (key) =>
          ids.includes(sessionKeyOccurrence(key, payment.id) ?? ""),
        ),
      }))
      .filter((refund) => refund.paise > 0);
    const settled =
      !isWaiting && sent.every((refund) => refund.status === "SUCCEEDED");
    const sentState = settled ? ("refunded" as const) : ("pending" as const);
    const pricePaise =
      sent.reduce((sum, refund) => sum + refund.paise, 0) ||
      (prices.get(ordinal) ?? 0);
    const cancelledPaise = sent.reduce(
      (sum, r) => sum + (r.sent?.cancelledPaise ?? 0),
      0,
    );
    return {
      pricePaise,
      ...(byMember && sent.length > 0
        ? {
            amountPaise: sent.reduce(
              (sum, r) => sum + (r.sent?.sentPaise ?? 0),
              0,
            ),
            ...(cancelledPaise > 0 && { cancelledPaise }),
          }
        : inTheirMoney(pricePaise)),
      taken: sent.length > 0 ? sentState : ("owed" as const),
    };
  };
  const now = new Date();
  for (const session of wanted) {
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
      offered(session) &&
      session.startsAt > now &&
      sessionsSold.includes(session.ordinal) &&
      (credit || openPaise > 0);
    // A part a person returned is told once the rest can no longer be taken.
    const taken = settled || (!open && paidSessionPart(paid, new Set(ids)));
    if (!taken && !open) continue;
    shares.set(session.id, {
      credit,
      ...(toOrganisation && { toOrganisation }),
      ...(taken
        ? returned(session.ordinal, ids)
        : { ...inTheirMoney(openPaise), pricePaise: openPaise, taken: null }),
    });
  }
  return shares;
}

/** The sessions moved after this seat was bought, each with the share it may still take or already took. */
export const readSeatMovedSessions = async (
  ...args: Parameters<typeof sizedMovedSessions>
): Promise<MovedSession[]> =>
  (await sizedMovedSessions(...args)).map(shownShare);

async function sizedMovedSessions(
  db: PrismaLike,
  appointmentId: string,
  order: SeatOrder,
): Promise<SizedSession<MovedSession>[]> {
  const { seat, payment } = order;
  if (!seat) return [];
  const joinedAt = seatJoinedAt(seat, payment);
  const moved = (await readMovedSessions(db, appointmentId)).filter(
    (session) => session.movedAt > joinedAt,
  );
  const shares = await seatShares(db, appointmentId, order, moved, () => true);
  return moved.map(({ id, ordinal, movedFrom }) => ({
    occurrenceId: id,
    ordinal,
    movedFrom,
    share: shares.get(id) ?? null,
  }));
}

export interface AddedSession {
  occurrenceId: string;
  ordinal: number;
  startsAt: Date;
  /** On a day the class had not promised when it was added. */
  outsideUsualDays: boolean;
  /** Until when the viewer may give it back; null when it neither clashed for them nor fell outside the usual days. */
  giveBackUntil: Date | null;
  share: MovedSession["share"];
}

/** The class's live sessions the host added after the sale. */
export async function readAddedSessions(
  db: Pick<PrismaLike, "appointmentOccurrence" | "bookingStatusHistory">,
  appointmentId: string,
) {
  const rows = await db.appointmentOccurrence.findMany({
    where: { appointmentId, ...MOVABLE_SESSION_WHERE },
    select: { id: true, ordinal: true, startsAt: true, endsAt: true },
  });
  const adds = await readSessionAdds(
    db,
    rows.map((row) => row.id),
  );
  return rows.flatMap((row) => {
    const add = adds.get(row.id);
    return add ? [{ ...row, ...add }] : [];
  });
}

/**
 * The sessions added after this seat was bought. For 48 hours one may be given back when it clashed with a booking
 * the learner already had, while that booking still stands, or when its day is not one the class promised.
 */
export const readSeatAddedSessions = async (
  ...args: Parameters<typeof sizedAddedSessions>
): Promise<AddedSession[]> =>
  (await sizedAddedSessions(...args)).map(shownShare);

async function sizedAddedSessions(
  db: PrismaLike,
  appointmentId: string,
  order: SeatOrder,
): Promise<SizedSession<AddedSession>[]> {
  const { seat, payment } = order;
  if (!seat) return [];
  const joinedAt = seatJoinedAt(seat, payment);
  const added = (await readAddedSessions(db, appointmentId)).filter(
    (session) => session.at > joinedAt,
  );
  const until = (session: (typeof added)[number]) =>
    session.outsidePromise || session.clashingSeatIds.has(seat.id)
      ? new Date(session.at.getTime() + GIVE_BACK_MS)
      : null;
  const now = new Date();
  const mayGoBack = new Set<string>();
  for (const session of added) {
    const deadline = until(session);
    if (!deadline || deadline <= now) continue;
    if (session.outsidePromise) {
      mayGoBack.add(session.id);
      continue;
    }
    const busy = await attendeeClashes(
      db,
      appointmentId,
      [seat.userId],
      session,
    );
    if (busy.length > 0) mayGoBack.add(session.id);
  }
  const shares = await seatShares(db, appointmentId, order, added, (session) =>
    mayGoBack.has(session.id),
  );
  return added.map((session) => ({
    occurrenceId: session.id,
    ordinal: session.ordinal,
    startsAt: session.startsAt,
    outsideUsualDays: session.outsidePromise,
    giveBackUntil: until(session),
    share: shares.get(session.id) ?? null,
  }));
}

/** The seat holders who may take a share of at least one of these sessions back, for the move's own notice. */
export async function seatsWithShareIn(
  db: Pick<
    PrismaLike,
    | "appointmentOccurrence"
    | "appointmentParticipant"
    | "dispute"
    | "overageEvent"
    | "payment"
    | "refund"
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
  const orders = await db.payment.findMany({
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
  const payments = await atSessionPrice(db, orders);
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

/** Gives one moved session, or an added one that may go back, up for the share its dialog showed; a repeat answers the first refund. */
export async function giveUpMovedSession(args: {
  appointmentId: string;
  occurrenceId: string;
  userId: string;
  shown: { amountPaise: number; cancelledPaise?: number; credit: boolean };
}) {
  const { appointmentId, occurrenceId, userId, shown } = args;
  // The lock a cancel, a move and the skip of a make-up take, so the session cannot change under the refund.
  return withAppointmentLock(appointmentId, async () => {
    const order = await readSeatOrder(prisma, appointmentId, userId);
    const { seat, payment } = order;
    const mayTake = (s: { occurrenceId: string; share: unknown }) =>
      s.occurrenceId === occurrenceId && s.share !== null;
    const moved = (await sizedMovedSessions(prisma, appointmentId, order)).find(
      mayTake,
    );
    const session =
      moved ??
      (await sizedAddedSessions(prisma, appointmentId, order)).find(mayTake);
    const share = session?.share;
    const why = moved
      ? "the host moved it"
      : "the host added it at a time that does not suit them";
    if (!session || !share || !seat || !payment) {
      throw unavailable(
        "This session's share can't be taken back. It may have started, the time to give it back may be over, or it was not part of your seat when it moved.",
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
        select: {
          id: true,
          paymentId: true,
          amountPaise: true,
          status: true,
          metadata: true,
        },
      });
      if (!refund)
        throw unavailable("This session's share is already being returned.");
      const answer = await answeredRefund(prisma, refund);
      return {
        refundId: refund.id,
        amountRefundedPaise: answer.amountPaise,
        status: answer.status,
      };
    }
    if (
      share.credit !== shown.credit ||
      share.amountPaise !== shown.amountPaise ||
      (share.cancelledPaise ?? 0) !== (shown.cancelledPaise ?? 0)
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
          cause: `session ${ordinal} given up — ${why}`,
        }),
      );
      return credited;
    }
    return refundSeatSession({
      payment,
      dedupeKey,
      amountPaise: share.pricePaise,
      reason: `class session ${occurrenceId} given up — ${why}`,
      initiatedByUserId: userId,
      refusal: "MOVED_SHARE_UNAVAILABLE",
    });
  });
}
