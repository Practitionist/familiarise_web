/**
 * Leaving (or being removed from) a webinar or class seat: the rule, the
 * release and the refund, shared by both participant DELETE routes.
 *
 * The rule runs inside the Serializable transaction and BEFORE the seat is
 * released, on the transaction client, so a refusal rolls back and the seat
 * stays:
 *   - an organiser removal refunds the balance of a webinar, or of a class
 *     nothing has been delivered of; from a class under way it refunds the
 *     undelivered share (every session not ended, in full);
 *   - a webinar is refused inside the host's window (REFUND_WINDOW_CLOSED) and
 *     refunded in full outside it; a next session the host moved after the
 *     purchase waives the window;
 *   - a class, before or after its first session, refunds each remaining
 *     session at its own notice on the ladder the seat was sold under.
 * The refund runs after the commit through the seat front door, keyed
 * `seat-leave:<participantId>` so a repeat never refunds twice.
 */

import { type UnpaidCharge } from "@/lib/appointments/payment-display";
import {
  oneAtSessionPrice,
  unpaidChargeAfter,
} from "@/lib/payments/billing/paid-by-member";
import { seatJoinedAt } from "@/lib/booking/seat-session";
import { Prisma } from "@prisma/client";

import prisma, { type Tx } from "@/lib/prisma";
import { withSerializableRetry } from "@/lib/db/serializable-retry";
import { findLiveEventSlot } from "@/lib/appointments/live-event-slot";
import {
  classLeaveRule,
  eventRefundWindowHours,
  quoteClassSeatRefund,
} from "@/lib/payments/operations/cancellation-policy";
import {
  POLICY_TERMS_INCLUDE,
  termsFromPolicyRow,
  type PolicyRow,
} from "@/lib/payments/operations/cancellation-policy-store";
import {
  REFUNDABLE_BALANCE_SELECT,
  owedBalancePaise,
} from "@/lib/payments/refundable-balance";
import { wholeReturnPaise } from "@/lib/payments/operations/credit-plan-return";
import { refundRemovedAttendeeSeat } from "@/lib/payments/operations/event-refunds";
import { isPriceFreePayment } from "@/lib/payments/funding-rail";
import {
  driveRefundOwed,
  heldMarkerRefusal,
  stampRefundOwed,
  type RefundOwedMarker,
} from "@/lib/payments/operations/refund-owed";
import {
  renewAppointmentLock,
  withAppointmentLock,
} from "@/utils/appointmentlock";
import {
  persistSeatRevocationInTx,
  revokeEndedSeatAccess,
} from "@/lib/stream/access-revocation";
import { scheduleAfter } from "@/lib/api/after-safe";
import { reportSeatSessionsUnknown } from "./seat-sessions-unknown";
import {
  bookingIsFrozen,
  REFUND_WAITS_FOR_DISPUTE_TEXT,
} from "@/lib/payments/dispute-guard";
import { cancelMoneyText, paidWithOf } from "./cancel-notice";
import { stageSeatRemoved } from "./seat-removed-notice";
import { flushNotificationsAfter } from "@/lib/novu/stage-then-attempt";
import { BookingRuleError } from "./booking-rule-error";
import { pendingVoidRefusal, seatCarriesMoney } from "./pending-void-gate";
import { seatLedger, seriesLedger, type SeatLedger } from "./class-series";
import {
  finishSeatOpenedNotices,
  stageSeatOpenedNotices,
} from "./event-waitlist";
import { liveParticipant, releaseParticipant } from "./participants";
import { syncExtraSeats } from "./extra-session-seats";
import { inRetimeFreeLeave } from "./retime-leave";
import { assertSeatQuoteConfirmed, sizeSeatLeaveTx } from "./seat-leave-quote";
import { startCutoffRefusal } from "./seat-leave-cutoff";
import type { SeatLeaveClick } from "@/schemas/seat-leave";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";

export type EventKind = "class" | "webinar";

/** What the refund after the commit should do; `sessions` is what a class seat gives up. */
export type SeatRefundPlan = ({ mode: "full" } | { amountPaise: number }) & {
  sessions?: number;
  /**
   * A learner's own leave and exit count a session under way as delivered (the
   * learner forfeits it) and give the share that count, so the share's
   * nothing-delivered and credit checks agree with the price.
   */
  deliveredHeld?: number;
  /** What each remaining session number the notice ladder pays under its price is paid. */
  sessionPrices?: ReadonlyMap<number, number>;
};

type Seat = {
  id: string;
  appointmentId: string;
  createdAt: Date;
  holdStartedAt: Date | null;
  /** The webinar window this seat was sold under; a class seat has none. */
  refundWindowHours: number | null;
  /** The sessions this seat paid for; null on a legacy seat. */
  sessionsPurchased: number | null;
  /** The class session numbers it was sold; empty on a webinar seat. */
  sessionsSold: number[];
  /** The ladder a class seat was sold under; null reads the platform ladder. */
  cancellationPolicy: PolicyRow | null;
};

const HOUR_MS = 3_600_000;

const eventFilter = (kind: EventKind, eventId: string) =>
  kind === "webinar" ? { webinarId: eventId } : { classId: eventId };

/** A session the host moved after this seat was bought (decision 6). */
export const movedAfter = (
  movedAt: Date | null | undefined,
  joinedAt: Date,
): boolean => !!movedAt && movedAt > joinedAt;

function windowClosed(windowHours: number): BookingRuleError {
  return new BookingRuleError(
    "REFUND_WINDOW_CLOSED",
    `Free cancellation ended ${windowHours} h before the start — this seat can no longer be refunded.`,
  );
}

/**
 * Refuse inside the window unless the next session was moved on the buyer; a
 * re-timed event's free leave is bounded by its retimeDeadlineAt instead.
 */
function assertOutsideWindow(
  next: { startsAt: Date; movedAt: Date | null } | null | undefined,
  joinedAt: Date,
  windowHours: number,
  now: Date,
  movesForgive = true,
): void {
  if (!next || (movesForgive && movedAfter(next.movedAt, joinedAt))) return;
  if ((next.startsAt.getTime() - now.getTime()) / HOUR_MS < windowHours) {
    throw windowClosed(windowHours);
  }
}

async function webinarWindowHours(
  tx: Tx,
  webinarId: string,
): Promise<number | null> {
  const w = await tx.webinar.findUnique({
    where: { id: webinarId },
    select: { webinarPlan: { select: { refundWindowHours: true } } },
  });
  return w?.webinarPlan?.refundWindowHours ?? null;
}

/**
 * The seat's paid order on this event, read once per transaction and passed to
 * the rule and the owed marker; a release never changes the payment row.
 */
async function seatPayment(
  tx: Tx,
  kind: EventKind,
  eventId: string,
  userId: string,
) {
  const payment = await tx.payment.findFirst({
    orderBy: { createdAt: "asc" },
    // One joined statement where "query" loads refunds, disputes and the policy
    // tiers separately. A free seat is read too: the refund door tells it apart.
    relationLoadStrategy: "join",
    where: {
      userId,
      appointment: eventFilter(kind, eventId),
      paymentStatus: "SUCCEEDED",
      deletedAt: null,
    },
    select: {
      id: true,
      amountPaise: true,
      originalAmountPaise: true,
      paymentIntent: true,
      createdAt: true,
      organizationId: true,
      goodwillCoveredPaise: true,
      disputes: REFUNDABLE_BALANCE_SELECT.disputes,
      refunds: { select: { amountPaise: true, status: true, purpose: true } },
      appointment: { select: { cancellationPolicy: POLICY_TERMS_INCLUDE } },
    },
  });
  return oneAtSessionPrice(tx, payment);
}

type SeatPayment = NonNullable<Awaited<ReturnType<typeof seatPayment>>>;

/** Holds the seat row, then its payment row, the order every seat release takes. */
async function lockSeatThenPaymentTx(
  tx: Tx,
  seatId: string,
  paymentId: string | null,
): Promise<void> {
  await tx.$queryRaw`SELECT id FROM "AppointmentParticipant" WHERE id = ${seatId} FOR UPDATE`;
  if (paymentId) {
    await tx.$queryRaw`SELECT id FROM "Payment" WHERE id = ${paymentId} FOR UPDATE`;
  }
}

/** The ledger's undelivered sessions as the class quote prices them. */
const pricedSessions = (ledger: SeatLedger) => ({
  remaining: ledger.remaining.map(({ ordinal, startsAt }) => ({
    startsAtMs: startsAt.getTime(),
    pricePaise: ledger.prices.get(ordinal) ?? 0,
  })),
  neverScheduledPaise: ledger.neverScheduledPaise,
});

/**
 * A class leave from its ledger on the ladder the seat was sold under. A next
 * session moved on the buyer refunds in full unless the class was re-timed,
 * whose free leave is bounded by its retimeDeadlineAt instead. An outage's
 * make-up refunds in full until it starts.
 */
function classSeatPricing(
  ledger: SeatLedger,
  payment: SeatPayment,
  seat: Pick<Seat, "cancellationPolicy">,
  joinedAt: Date,
  now: Date,
  movesForgive: boolean,
) {
  const next = ledger.remaining[0];
  return quoteClassSeatRefund({
    policy: termsFromPolicyRow(seat.cancellationPolicy),
    isExpertInitiated: false,
    ...pricedSessions(ledger),
    movedStartsMs:
      movesForgive && next && movedAfter(next.movedAt, joinedAt)
        ? [next.startsAt.getTime()]
        : [],
    outageMakeUpStartsMs: ledger.remaining
      .filter((r) => r.replacesOutage)
      .map((r) => r.startsAt.getTime()),
    // What is already owed or paid, and the balance, are the released-seat share's.
    refundablePaise: Number(payment.amountPaise),
    nowMs: now.getTime(),
  });
}

/** What {@link classSeatPricing} refunds for the whole leave. */
export const classSeatQuote = (
  ...args: Parameters<typeof classSeatPricing>
): number => classSeatPricing(...args).refundPaise;

/** The remaining session numbers a leave pays under their price, from the quote itself. */
function shortNoticePrices(
  ledger: SeatLedger,
  startPricesPaise: readonly number[],
): ReadonlyMap<number, number> | undefined {
  // The ledger lists its remaining sessions earliest first, as the quote prices them.
  const short = ledger.remaining.flatMap(({ ordinal }, i) =>
    startPricesPaise[i] < (ledger.prices.get(ordinal) ?? 0)
      ? [[ordinal, startPricesPaise[i]] as const]
      : [],
  );
  return short.length > 0 ? new Map(short) : undefined;
}

/** The self-leave rule, inside the caller's transaction. Throws to refuse. */
/** A class void whose verdict is unconfirmed may yet be held, so a paid leave or exit waits rather than price it; a free seat leaves at once. */
async function refuseWhileVoidPending(
  tx: Tx,
  seat: Seat,
  payment: SeatPayment | null,
  userId: string,
  now: Date,
): Promise<void> {
  if (!seatCarriesMoney(payment)) return;
  const message = await pendingVoidRefusal(tx, {
    appointmentId: seat.appointmentId,
    readerUserId: userId,
    action: "leave",
    now,
  });
  if (message) throw new BookingRuleError("EXIT_WAITS_FOR_VERDICT", message);
}

export async function planSelfLeave(
  tx: Tx,
  kind: EventKind,
  eventId: string,
  seat: Seat,
  payment: SeatPayment | null,
  userId: string,
  now = new Date(),
): Promise<SeatRefundPlan> {
  if (kind === "webinar") {
    const windowHours = eventRefundWindowHours(
      seat.refundWindowHours,
      await webinarWindowHours(tx, eventId),
    );
    // An order captured after a move still bought the old time; a seat bought again bought at its paid hold.
    const joinedAt =
      seat.holdStartedAt ??
      (payment && payment.createdAt < seat.createdAt
        ? payment.createdAt
        : seat.createdAt);
    if (await inRetimeFreeLeave(tx, "webinar", eventId, joinedAt, now)) {
      return { mode: "full" };
    }
    const [next, event] = await Promise.all([
      findLiveEventSlot(
        { webinarId: eventId },
        { order: "asc", startsAtGte: now },
        tx,
      ),
      tx.webinar.findUnique({
        where: { id: eventId },
        select: { retimeDeadlineAt: true },
      }),
    ]);
    assertOutsideWindow(
      next,
      joinedAt,
      windowHours,
      now,
      !event?.retimeDeadlineAt,
    );
    return { mode: "full" };
  }
  await refuseWhileVoidPending(tx, seat, payment, userId, now);
  if (!payment) return { mode: "full" };
  const joinedAt = seatJoinedAt(seat, payment);
  const ledger = await seatLedger(
    tx,
    {
      appointmentId: seat.appointmentId,
      createdAt: joinedAt,
      sessionsSold: seat.sessionsSold,
    },
    payment.amountPaise,
    now,
  );
  const sessions = ledger.remaining.length + ledger.neverScheduled;
  // The host moved the class after this purchase: until retimeDeadlineAt, leaving
  // refunds every undelivered session in full.
  if (await inRetimeFreeLeave(tx, "class", eventId, joinedAt, now)) {
    return {
      amountPaise: fullUndeliveredQuote(ledger, payment, now),
      sessions,
      deliveredHeld: ledger.deliveredHeld + ledger.inProgressHeld,
    };
  }
  const cls = await tx.class.findUnique({
    where: { id: eventId },
    select: { retimeDeadlineAt: true },
  });
  const movesForgive = !cls?.retimeDeadlineAt;
  const quote = classSeatPricing(
    ledger,
    payment,
    seat,
    joinedAt,
    now,
    movesForgive,
  );
  const sessionPrices = shortNoticePrices(ledger, quote.startPricesPaise);
  // A session under way when the attendee leaves is theirs to forfeit, so it
  // counts as delivered and the ladder prices only what has not started.
  return {
    amountPaise: quote.refundPaise,
    sessions,
    deliveredHeld: ledger.deliveredHeld + ledger.inProgressHeld,
    ...(sessionPrices ? { sessionPrices } : {}),
  };
}

/**
 * #1780 E-5 — the exit right (`exitRightFor`): the learner leaves with every
 * undelivered session refunded, no ladder, less any session already refunded
 * on its own. Refused otherwise.
 */
async function planSeriesExit(
  tx: Tx,
  seat: Seat,
  payment: SeatPayment | null,
  userId: string,
  now = new Date(),
): Promise<SeatRefundPlan> {
  const series = await seriesLedger(tx, seat.appointmentId, now);
  if (!series.exitRight) {
    throw new BookingRuleError(
      "EXIT_NOT_AVAILABLE",
      "This class has not missed enough sessions for a full-refund exit.",
    );
  }
  await refuseWhileVoidPending(tx, seat, payment, userId, now);
  if (!payment) return { mode: "full" };
  const joinedAt = seatJoinedAt(seat, payment);
  const ledger = await seatLedger(
    tx,
    {
      appointmentId: seat.appointmentId,
      createdAt: joinedAt,
      sessionsSold: seat.sessionsSold,
    },
    payment.amountPaise,
    now,
  );
  return {
    amountPaise: fullUndeliveredQuote(ledger, payment, now),
    sessions: ledger.remaining.length + ledger.neverScheduled,
    deliveredHeld: ledger.deliveredHeld + ledger.inProgressHeld,
  };
}

/** Every undelivered session at its full price. */
function fullUndeliveredQuote(
  ledger: SeatLedger,
  payment: SeatPayment,
  now: Date,
): number {
  const quote = quoteClassSeatRefund({
    policy: termsFromPolicyRow(payment.appointment?.cancellationPolicy),
    isExpertInitiated: true,
    ...pricedSessions(ledger),
    refundablePaise: Number(payment.amountPaise),
    nowMs: now.getTime(),
  });
  return quote.refundPaise;
}

export type SeatLeaveQuote =
  | { seated: false }
  | {
      seated: true;
      /** The window refuses this leave now (REFUND_WINDOW_CLOSED). */
      refused: boolean;
      message: string | null;
      estimatedRefundPaise: number;
      /** The learner pays the seat whole past their limit, so all that goes back is theirs. */
      paidByMember?: true;
      /** What the learner paid themselves past their limit and gets back beside it, and what they no longer owe. */
      memberRefundPaise?: number;
      memberCancelledPaise?: number;
      /** Class sessions the seat gives up; null for a webinar. */
      remainingSessions: number | null;
      currency: string;
      /** Nothing was paid for the seat, so leaving refunds nothing (`seatRefundOwed`'s rule). */
      freeBooking: boolean;
      /** A payment carrying money or credit funds the seat. */
      paid: boolean;
      creditRestoresInFull: boolean;
      /** A refund on the payment does not record what it paid for: a person sizes this one. */
      supportDecides: boolean;
      /** The ladder a class seat was sold under, in one sentence; null for a webinar. */
      leaveRule: string | null;
    };

/**
 * #1780 D-4/D-6 — what leaving this seat right now pays back, for the preview
 * route and the class detail line. The same rule as the DELETE, read-only.
 */
export async function quoteSeatLeave(
  kind: EventKind,
  eventId: string,
  userId: string,
  opts: { exit?: boolean } = {},
): Promise<SeatLeaveQuote> {
  let unknownSeat: string | null = null;
  const quote = await prisma.$transaction(async (tx) => {
    const seat = await tx.appointmentParticipant.findFirst({
      relationLoadStrategy: "join",
      where: {
        appointment: eventFilter(kind, eventId),
        ...liveParticipant(userId),
        role: "LEARNER",
      },
      select: {
        id: true,
        appointmentId: true,
        createdAt: true,
        holdStartedAt: true,
        refundWindowHours: true,
        sessionsPurchased: true,
        sessionsSold: true,
        cancellationPolicy: POLICY_TERMS_INCLUDE,
      },
    });
    if (!seat) return { seated: false } as const;
    const payment = await seatPayment(tx, kind, eventId, userId);
    const base = {
      seated: true as const,
      currency: SETTLEMENT_CURRENCY,
      remainingSessions: null as number | null,
      freeBooking:
        payment !== null &&
        isPriceFreePayment({
          paymentIntent: payment.paymentIntent,
          amountPaise: Number(payment.amountPaise),
          listPricePaise: Number(payment.originalAmountPaise),
        }),
      paid: seatCarriesMoney(payment),
      leaveRule:
        kind === "class"
          ? classLeaveRule(termsFromPolicyRow(seat.cancellationPolicy).tiers)
          : null,
    };
    try {
      const now = new Date();
      const started = await startCutoffRefusal(kind, eventId, now, tx);
      if (started) throw started;
      const plan = opts.exit
        ? await planSeriesExit(tx, seat, payment, userId, now)
        : await planSelfLeave(tx, kind, eventId, seat, payment, userId, now);
      const { terms } = await sizeSeatLeaveTx(tx, {
        appointmentId: seat.appointmentId,
        userId,
        payment,
        plan,
        seat,
        at: now,
        cause: opts.exit ? "seat-exit" : "seat-leave",
        write: false,
      });
      return {
        ...base,
        refused: false,
        message: null,
        estimatedRefundPaise: terms.refundPaise,
        paidByMember: terms.paidByMember,
        memberRefundPaise: terms.memberRefundPaise,
        memberCancelledPaise: terms.memberCancelledPaise,
        creditRestoresInFull: terms.creditRestoresInFull,
        paid: terms.paid,
        supportDecides: terms.supportDecides,
        remainingSessions: plan.sessions ?? null,
      };
    } catch (error) {
      if (!(error instanceof BookingRuleError)) throw error;
      if (error.code === "SEAT_SESSIONS_UNKNOWN") unknownSeat = seat.id;
      return {
        ...base,
        refused: true,
        message: error.message,
        estimatedRefundPaise: 0,
        creditRestoresInFull: false,
        supportDecides: false,
      };
    }
  });
  if (unknownSeat) await reportSeatSessionsUnknown(unknownSeat);
  return quote;
}

/** The refund a seat's release owes, as its door is asked to authorise it. */
export interface SeatRefundAsk {
  participantId: string;
  paymentId: string;
  amountPaise: number;
}

/**
 * Release one seat under the rule, stamp the refund it owes in the same commit,
 * then refund it. Returns null when there was no live seat to release (DELETE
 * is idempotent). Throws BookingRuleError when the rule refuses; the
 * transaction has rolled back and the seat stays. Serialised with whole-event
 * cancel and the session settle sweep on the event's appointment lock.
 */
export async function leaveEventSeat(args: {
  kind: EventKind;
  eventId: string;
  userId: string;
  actorUserId: string;
  isSelfLeave: boolean;
  /** The class exit right (E-5): a full refund of the undelivered sessions. */
  exit?: boolean;
  /** The terms the learner's dialog showed; a self-leave commits only these. */
  expected?: SeatLeaveClick;
  /** Asked in the release's transaction about the refund it owes; a throw rolls the release back. */
  authorizeRefund?: (tx: Tx, refund: SeatRefundAsk) => Promise<void>;
}) {
  const filter = eventFilter(args.kind, args.eventId);
  const eventAppointment = await prisma.appointment.findFirst({
    where: filter,
    select: { id: true },
  });
  if (!eventAppointment) return null;
  const keyPrefix = args.exit ? "seat-exit" : "seat-leave";
  let seenSeat: string | null = null;
  const released = await withAppointmentLock(eventAppointment.id, (lock) =>
    withSerializableRetry(async () => {
      await renewAppointmentLock(lock);
      return prisma.$transaction(
        async (tx) => {
          const seat = await tx.appointmentParticipant.findFirst({
            relationLoadStrategy: "join",
            where: {
              appointment: filter,
              ...liveParticipant(args.userId),
              role: "LEARNER",
            },
            select: {
              id: true,
              status: true,
              appointmentId: true,
              createdAt: true,
              holdStartedAt: true,
              refundWindowHours: true,
              sessionsPurchased: true,
              sessionsSold: true,
              cancellationPolicy: POLICY_TERMS_INCLUDE,
            },
          });
          if (!seat) return null;
          seenSeat = seat.id;
          const payment = await seatPayment(
            tx,
            args.kind,
            args.eventId,
            args.userId,
          );
          await lockSeatThenPaymentTx(tx, seat.id, payment?.id ?? null);
          // Read after every lock the leave waits on: the instant the cutoff is
          // judged at, the refund priced at, the release recorded at, and the
          // waitlist told at.
          const pricedAt = new Date();
          // The learner's own leave is refused once the event has started, at this instant.
          if (args.isSelfLeave) {
            const started = await startCutoffRefusal(
              args.kind,
              args.eventId,
              pricedAt,
              tx,
            );
            if (started) throw started;
          }
          let plan: SeatRefundPlan = { mode: "full" };
          if (args.exit) {
            plan = await planSeriesExit(
              tx,
              seat,
              payment,
              args.userId,
              pricedAt,
            );
          } else if (args.isSelfLeave) {
            plan = await planSelfLeave(
              tx,
              args.kind,
              args.eventId,
              seat,
              payment,
              args.userId,
              pricedAt,
            );
          }
          // The status read above pins the CAS, so the history needs no second read.
          const count = await releaseParticipant(
            tx,
            { id: seat.id, role: "LEARNER" },
            {
              fromIn: [seat.status],
              // An organiser removal marks the seat, which blocks a rejoin until the block is lifted.
              ...(args.isSelfLeave
                ? {}
                : { data: { removedByUserId: args.actorUserId } }),
              history: {
                reason: args.isSelfLeave ? "self_leave" : "organiser_removal",
                actorUserId: args.actorUserId,
                at: pricedAt,
              },
            },
          );
          if (count === 0) return null;
          if (args.kind === "class") {
            await syncExtraSeats(tx, seat.appointmentId, pricedAt);
          }
          // Terms other than the learner confirmed roll the release back.
          const sized = await sizeSeatLeaveTx(tx, {
            appointmentId: seat.appointmentId,
            userId: args.userId,
            payment,
            plan,
            seat,
            at: pricedAt,
            cause: keyPrefix,
            write: true,
          });
          if (args.isSelfLeave) {
            assertSeatQuoteConfirmed(sized.terms, args.expected);
          }
          plan = sized.plan;
          const supportReason = sized.supportReason;
          const settled = sized.settled;
          const seatRevocation = await persistSeatRevocationInTx(
            tx,
            eventAppointment.id,
            [args.userId],
          );
          const owed = payment
            ? seatRefundOwed(payment, plan, `${keyPrefix}:${seat.id}`)
            : null;
          // Only the door that owns the marker drives it: another door's
          // refund still owed refuses the leave with nothing committed.
          if (owed && !(await stampRefundOwed(tx, owed))) {
            throw await heldMarkerRefusal(
              tx,
              owed.paymentId,
              { seatId: seat.id },
              "seat",
            );
          }
          if (payment && owed) {
            await args.authorizeRefund?.(tx, {
              participantId: seat.id,
              paymentId: payment.id,
              amountPaise:
                owed.amountPaise ?? (await wholeReturnPaise(tx, payment)),
            });
          }
          const seatOpened = await stageSeatOpenedNotices(
            tx,
            seat.appointmentId,
            pricedAt,
          );
          const notices = await stageRemoval(tx, {
            ...args,
            appointmentId: eventAppointment.id,
            payment,
            owed,
          });
          return {
            seat,
            plan,
            payment,
            owed,
            notices,
            seatOpened,
            seatRevocation,
            supportReason,
            settled,
          };
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
          maxWait: 10_000,
          timeout: 15_000,
        },
      );
    }),
  ).catch(async (error: unknown) => {
    if (
      seenSeat &&
      error instanceof BookingRuleError &&
      error.code === "SEAT_SESSIONS_UNKNOWN"
    ) {
      await reportSeatSessionsUnknown(seenSeat);
    }
    throw error;
  });
  if (!released) return null;
  // Scheduled before the refund, so a refund failure cannot hold them back.
  if (released.notices) {
    await flushNotificationsAfter(released.notices, "seat-leave.removed");
  }
  await scheduleAfter(
    () => finishSeatOpenedNotices(released.seatOpened),
    "seat-leave.seat-opened",
  );

  // A share left to a person sends nothing; the operator item is in the commit.
  // A seat that owes nothing answers what the refund door would, without calling it.
  const refund = released.supportReason
    ? null
    : (settledRefund(released.settled) ??
      (await refundRemovedAttendeeSeat({
        kind: args.kind,
        eventId: args.eventId,
        attendeeUserId: args.userId,
        initiatedByUserId: args.actorUserId,
        initiatedBy: args.isSelfLeave ? "attendee" : "organiser",
        ...("mode" in released.plan
          ? { mode: released.plan.mode }
          : { amountPaise: released.plan.amountPaise }),
        dedupeKey: `${keyPrefix}:${released.seat.id}`,
        ...(released.payment ? { paymentId: released.payment.id } : {}),
      })));
  // Clears the marker by replaying the refund just made, or retries it once;
  // a death before this line leaves the marker for retry-auto-refunds.
  if (released.owed) {
    await driveRefundOwed(released.owed, {
      initiatedByUserId: args.actorUserId,
    });
  }
  await revokeEndedSeatAccess(
    eventAppointment.id,
    [args.userId],
    released.seatRevocation,
  );
  return {
    refund: refundAsAnswered(released, refund),
    supportReason: released.supportReason,
  };
}

/** The refund as it is answered, with a charge the learner no longer owes. */
function refundAsAnswered(
  released: { payment: SeatPayment | null; owed: RefundOwedMarker | null },
  refund: SeatRefundAnswer,
): SeatRefundAnswer {
  const by = released.payment?.paidByMember;
  if (!by || !refund || !released.owed) return refund;
  const unpaidCharge = unpaidChargeAfter(
    by,
    released.owed.amountPaise ?? by.leftPaise,
  );
  return unpaidCharge.cancelledPaise > 0 ? { ...refund, unpaidCharge } : refund;
}

/** The removed attendee's notices; a learner who leaves by themselves gets none. */
async function stageRemoval(
  tx: Tx,
  seat: {
    isSelfLeave: boolean;
    appointmentId: string;
    userId: string;
    actorUserId: string;
    payment: SeatPayment | null;
    owed: RefundOwedMarker | null;
  },
) {
  if (seat.isSelfLeave) return null;
  return stageSeatRemoved(tx, {
    appointmentId: seat.appointmentId,
    attendeeUserId: seat.userId,
    actorUserId: seat.actorUserId,
    refundText: await removedSeatMoneyText(tx, seat.payment, seat.owed),
  });
}

/** What a removed attendee is told of their money while its refund is only owed. */
async function removedSeatMoneyText(
  tx: Tx,
  payment: SeatPayment | null,
  owed: RefundOwedMarker | null,
): Promise<string | undefined> {
  if (!payment || !owed) return undefined;
  const paidWith = paidWithOf(payment.id, payment.paidByMember);
  if (await bookingIsFrozen(tx, { id: { in: paidWith } })) {
    return REFUND_WAITS_FOR_DISPUTE_TEXT;
  }
  return cancelMoneyText(
    owed,
    { ...payment, paidByMember: payment.paidByMember ?? null },
    owed.amountPaise ?? (await wholeReturnPaise(tx, payment)),
  );
}
type SeatRefundSummary = NonNullable<
  Awaited<ReturnType<typeof refundRemovedAttendeeSeat>>
>;
type SeatRefundAnswer =
  (SeatRefundSummary & { unpaidCharge?: UnpaidCharge }) | null;

/** The refund summary for a seat that owes nothing: nothing was paid, or every held session was delivered. */
function settledRefund(
  settled: "NOTHING_PAID" | "DELIVERED" | null,
): Awaited<ReturnType<typeof refundRemovedAttendeeSeat>> {
  if (settled === "NOTHING_PAID") {
    return {
      amountRefundedPaise: 0,
      refundPct: 100,
      rail: null,
      freeBooking: true,
    };
  }
  if (settled === "DELIVERED") {
    return { amountRefundedPaise: 0, refundPct: 0, rail: null };
  }
  return null;
}

/**
 * The marker for this seat's refund, under the key the seat door's Refund row
 * carries (`<key>:pay:<paymentId>`); null when nothing is owed.
 */
function seatRefundOwed(
  payment: SeatPayment,
  plan: SeatRefundPlan,
  key: string,
): RefundOwedMarker | null {
  // A free seat owes nothing and writes no refund record.
  if (
    isPriceFreePayment({
      paymentIntent: payment.paymentIntent,
      amountPaise: Number(payment.amountPaise),
      listPricePaise: Number(payment.originalAmountPaise),
    })
  )
    return null;
  const balance = owedBalancePaise(Number(payment.amountPaise), payment);
  const amountPaise =
    "mode" in plan ? null : Math.min(plan.amountPaise, balance);
  if (amountPaise !== null && amountPaise <= 0) return null;
  return {
    paymentId: payment.id,
    amountPaise,
    key: `${key}:pay:${payment.id}`,
    reason: "seat released",
  };
}
