/**
 * Which sessions of a booking keep their place in the sponsor organisation's limit when only part of the price goes
 * back: those held, those still waiting for their verdict, and those the learner cancelled too late for a full refund.
 */
import type { Prisma } from "@prisma/client";

import { isDelivered } from "@/lib/booking/class-series";
import {
  isRuledOwedInFull,
  sessionsCancelledLate,
} from "@/lib/booking/late-outage";
import { isSettleableVoidVerdict } from "@/lib/booking/misses";
import { seatReleasedAt } from "@/lib/booking/seat-history";
import {
  computeRefundPct,
  PLATFORM_DEFAULT_TERMS,
} from "@/lib/payments/operations/cancellation-policy";
import type { Tx } from "@/lib/prisma";

const sessionSelect = {
  id: true,
  ordinal: true,
  startsAt: true,
  endsAt: true,
  deletedAt: true,
  isTentative: true,
  completionStatus: true,
  voidedAt: true,
  seatsSettledAt: true,
  outcome: true,
  outcomeConfirmedAt: true,
} satisfies Prisma.AppointmentOccurrenceSelect;
type Session = Prisma.AppointmentOccurrenceGetPayload<{
  select: typeof sessionSelect;
}>;

/** Held by `at`, or ended by then and still waiting for the verdict that says whether it was. */
const heldOrUndecided = (session: Session, at: Date): boolean =>
  session.deletedAt === null &&
  !session.isTentative &&
  (isDelivered(session, at) ||
    (session.completionStatus === "VOIDED" &&
      session.seatsSettledAt === null &&
      !isSettleableVoidVerdict(session)));

const keptSelect = {
  id: true,
  appointmentIds: true,
  payment: {
    select: {
      id: true,
      amountPaise: true,
      originalAmountPaise: true,
      refundOwedKey: true,
      appointment: {
        select: {
          id: true,
          classId: true,
          consultation: { select: { status: true } },
          mentorship: {
            select: {
              status: true,
              sessionsTotal: true,
              mentorshipPlan: {
                select: { totalSessions: true, pricePaise: true },
              },
            },
          },
          occurrences: { select: sessionSelect },
        },
      },
    },
  },
} satisfies Prisma.BookingUtilizationSelect;
export type MeteredBooking = Prisma.Result<
  Tx["bookingUtilization"],
  { select: typeof keptSelect },
  "findFirstOrThrow"
>;

/** A booking counted in a programme's limit, with its sessions. */
export const readMeteredBooking = (
  tx: Pick<Tx, "bookingUtilization">,
  payment: Prisma.PaymentWhereInput,
): Promise<MeteredBooking | null> =>
  tx.bookingUtilization.findFirst({
    relationLoadStrategy: "join",
    where: { payment },
    select: keptSelect,
  });

/** What a refund of part of a booking leaves in the limit: whole uses, and what they still cost, in sessions. */
export interface Kept {
  uses: number;
  /** One cancelled late costs the share of its price that was not refunded. */
  paidFor: number;
}

const notRefunded = (sharesBps: readonly number[]): number =>
  sharesBps.reduce((sum, bps) => sum + (10_000 - bps) / 10_000, 0);

/**
 * The counted sessions of a mentorship that were never held, those owed in full first, how many of them keep their
 * place all the same, and what a refund of part of the price leaves of them all.
 */
export async function unheldSessionsOf(
  tx: Pick<Tx, "systemEvent">,
  { appointmentIds, payment: { appointment } }: MeteredBooking,
): Promise<{ unheld: string[]; cancelledLate: number; kept: Kept }> {
  const sessions = appointment?.occurrences ?? [];
  const now = new Date();
  const idsOf = (is: (session: Session) => boolean) =>
    new Set(sessions.filter(is).map((s) => s.id));
  const kept = idsOf((s) => heldOrUndecided(s, now));
  const owedInFull = idsOf(isRuledOwedInFull);
  const unheld = appointmentIds
    .filter((id) => !kept.has(id))
    .sort((a, b) => Number(owedInFull.has(b)) - Number(owedInFull.has(a)));
  const late =
    appointment?.mentorship?.status === "CANCELLED"
      ? await sessionsCancelledLate(tx, appointment.id, sessions, unheld)
      : [];
  const held = appointmentIds.length - unheld.length;
  return {
    unheld,
    cancelledLate: late.length,
    kept: { uses: held + late.length, paidFor: held + notRefunded(late) },
  };
}

const NOTHING_KEPT: Kept = { uses: 0, paidFor: 0 };

/** The sessions of a class seat that keep their place: on a seat the learner left, those too near the leave count too, unless all it had not had was refunded. */
async function classSessionsKept(
  tx: Pick<Tx, "appointmentParticipant" | "bookingStatusHistory">,
  { payment }: MeteredBooking,
  refundedPaise: number,
): Promise<Kept> {
  const seat = await tx.appointmentParticipant.findFirst({
    where: { paymentId: payment.id, role: "LEARNER" },
    select: { id: true, sessionsSold: true },
  });
  if (!seat || seat.sessionsSold.length === 0) return NOTHING_KEPT;
  const leftAt = (await seatReleasedAt(tx, [seat.id])).get(seat.id);
  const at = leftAt ?? new Date();
  const sold = (payment.appointment?.occurrences ?? []).filter((s) =>
    seat.sessionsSold.includes(s.ordinal),
  );
  const numbers = (is: (session: Session) => boolean) =>
    new Set(sold.filter(is).map((s) => s.ordinal));
  const kept = numbers((s) => heldOrUndecided(s, at));
  const notHad = seat.sessionsSold.length - kept.size;
  const allReturned =
    Math.floor((payment.amountPaise * notHad) / seat.sessionsSold.length) <=
    refundedPaise + seat.sessionsSold.length;
  if (!leftAt || allReturned) return { uses: kept.size, paidFor: kept.size };
  const shareBps = (s: Session) =>
    Math.round(
      computeRefundPct(
        PLATFORM_DEFAULT_TERMS,
        (s.startsAt.getTime() - at.getTime()) / 3_600_000,
        false,
      ) * 100,
    );
  const tooNear = sold.filter(
    (s) =>
      !kept.has(s.ordinal) &&
      s.deletedAt === null &&
      s.completionStatus !== "VOIDED" &&
      s.completionStatus !== "CANCELLED" &&
      s.endsAt > at &&
      shareBps(s) < 10_000,
  );
  return {
    uses: kept.size + new Set(tooNear.map((s) => s.ordinal)).size,
    paidFor: kept.size + notRefunded(tooNear.map(shareBps)),
  };
}

/** What a refund of part of a booking's price may not give back of the limit. `refundedPaise` is all of it so far. */
export async function usesKept(
  tx: Tx,
  paymentId: string,
  refundedPaise: number,
): Promise<Kept> {
  const booking = await readMeteredBooking(tx, { id: paymentId });
  const appointment = booking?.payment.appointment;
  if (!booking || !appointment) return NOTHING_KEPT;
  if (appointment.mentorship) {
    return (await unheldSessionsOf(tx, booking)).kept;
  }
  if (appointment.classId) return classSessionsKept(tx, booking, refundedPaise);
  const now = new Date();
  const held = appointment.occurrences.some((s) => heldOrUndecided(s, now));
  return {
    uses: held || appointment.consultation?.status === "CANCELLED" ? 1 : 0,
    paidFor: held ? 1 : 0,
  };
}
