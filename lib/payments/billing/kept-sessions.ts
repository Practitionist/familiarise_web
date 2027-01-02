/**
 * Which sessions of a booking keep their place in the sponsor organisation's limit when only part of the price goes
 * back: those held, those still waiting for their verdict, and those the learner cancelled too late for a full refund.
 */
import type { Prisma } from "@prisma/client";

import type { KeptSessions } from "@/lib/api/organizations/usage-periods";
import { isDelivered } from "@/lib/booking/class-series";
import { holdsPlanWeek, sessionsTotalOf } from "@/lib/booking/entitlement";
import {
  isRuledOwedInFull,
  type SessionReading,
  sessionsCancelledLate,
} from "@/lib/booking/plan-cancel-quote";
import { isSettleableVoidVerdict } from "@/lib/booking/misses";
import { seatReleasedAt } from "@/lib/booking/seat-history";
import { computeRefundPct } from "@/lib/payments/operations/cancellation-policy";
import {
  POLICY_TERMS_INCLUDE,
  termsFromPolicyRow,
} from "@/lib/payments/operations/cancellation-policy-store";
import { returnedShares } from "@/lib/payments/operations/plan-payers";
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
      taxAmountPaise: true,
      refundOwedKey: true,
      organizationId: true,
      legs: { select: { source: true } },
      appointment: {
        select: {
          id: true,
          classId: true,
          consultation: { select: { status: true } },
          mentorship: {
            select: {
              status: true,
              sessionsTotal: true,
              sessionsRefunded: true,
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
  /** Which sessions of a mentorship those are, so that each of the others goes back to the period that counted it. */
  sessions?: KeptSessions;
}

const notRefunded = (sharesBps: readonly number[]): number =>
  sharesBps.reduce((sum, bps) => sum + (10_000 - bps) / 10_000, 0);

/** The counted sessions of a mentorship that were never held, those owed in full first, and how many are. */
export function unheldOf(
  { appointmentIds, payment: { appointment } }: MeteredBooking,
  readAs: ReadonlyMap<string, SessionReading> = new Map(),
): { unheld: string[]; owedInFull: number; heldOfAll: number } {
  const sessions = appointment?.occurrences ?? [];
  const now = new Date();
  const kept = new Set<string>();
  const owed = new Set<string>();
  for (const s of sessions) {
    const reading = readAs.get(s.id);
    if (reading ? reading === "held" : heldOrUndecided(s, now)) kept.add(s.id);
    if (reading ? reading === "owed" : isRuledOwedInFull(s)) owed.add(s.id);
  }
  const unheld = appointmentIds
    .filter((id) => !kept.has(id))
    .sort((a, b) => Number(owed.has(b)) - Number(owed.has(a)));
  return {
    unheld,
    owedInFull: unheld.filter((id) => owed.has(id)).length,
    heldOfAll: kept.size,
  };
}

/** The counted sessions a mentorship has given back, and what a refund of part of its price leaves of the rest. */
interface GivenBack {
  /** The share of its price each got back, in basis points, the fullest first. */
  returnedBps: number[];
  kept: Kept;
  /** Every session of the plan that was given back, counted or not, in sessions; null while it runs. */
  soldReturned: number | null;
}

/** A closed mentorship gave back every session it did not hold, one cancelled too late only in part. */
export async function givenBackAtClose(
  tx: Pick<Tx, "systemEvent">,
  booking: MeteredBooking,
  readAs?: ReadonlyMap<string, SessionReading>,
): Promise<GivenBack> {
  const { appointment } = booking.payment;
  const plan = appointment?.mentorship;
  const { unheld, heldOfAll } = unheldOf(booking, readAs);
  const late =
    appointment && plan?.status === "CANCELLED"
      ? await sessionsCancelledLate(
          tx,
          appointment.id,
          appointment.occurrences,
          unheld,
          readAs,
        )
      : new Map<string, number>();
  const notHeld = new Set(unheld);
  const held = booking.appointmentIds.length - unheld.length;
  const lateBps = [...late.values()];
  return {
    returnedBps: returnedShares(unheld.length - late.size, lateBps),
    kept: {
      uses: held + late.size,
      paidFor: held + notRefunded(lateBps),
      sessions: new Map(
        booking.appointmentIds.flatMap((id) => {
          const returnedBps = late.get(id) ?? (notHeld.has(id) ? null : 0);
          return returnedBps === null
            ? []
            : [[id, notRefunded([returnedBps])] as const];
        }),
      ),
    },
    soldReturned: plan
      ? sessionsTotalOf(plan) - heldOfAll - notRefunded(lateBps)
      : null,
  };
}

/** `ids` in their order, those a refund paid by name after the others. */
export const namedLast = (
  ids: readonly string[],
  refundedByName: ReadonlySet<string>,
): string[] => [
  ...ids.filter((id) => !refundedByName.has(id)),
  ...ids.filter((id) => refundedByName.has(id)),
];

/**
 * A running mentorship gave back only the counted sessions a refund took off it for good: gone from the plan, with no
 * room left to set another in their place. `takesOff` more are about to go.
 */
export function givenBackWhileRunning(
  { appointmentIds, payment: { appointment } }: MeteredBooking,
  takesOff = 0,
  /** One that is about to be void. */
  lostId?: string,
  /** Those a refund paid by name: they are given back before any other. */
  refundedByName: ReadonlySet<string> = new Set(),
): GivenBack {
  const plan = appointment?.mentorship;
  const standing = new Set(
    (appointment?.occurrences ?? [])
      .filter((s) => s.id !== lostId && holdsPlanWeek(s))
      .map((s) => s.id),
  );
  const goneIds = appointmentIds.filter((id) => !standing.has(id));
  const gone = goneIds.length;
  const room = plan
    ? sessionsTotalOf(plan) - plan.sessionsRefunded - takesOff - standing.size
    : gone;
  const left = Math.min(gone, Math.max(0, gone - Math.max(0, room)));
  const uses = appointmentIds.length - left;
  // A session set later takes the place of the first one gone and not refunded by name, so the last ones are those given back.
  const back = new Set(namedLast(goneIds, refundedByName).slice(gone - left));
  return {
    returnedBps: returnedShares(left, []),
    kept: {
      uses,
      paidFor: uses,
      sessions: new Map(
        appointmentIds.flatMap((id) =>
          back.has(id) ? [] : [[id, 1] as const],
        ),
      ),
    },
    soldReturned: null,
  };
}

const NOTHING_KEPT: Kept = { uses: 0, paidFor: 0 };

/** The sessions of a class seat that keep their place: on a seat the learner left, those too near the leave count too, unless all it had not had was refunded. */
async function classSessionsKept(
  tx: Pick<Tx, "appointmentParticipant" | "bookingStatusHistory">,
  { payment }: MeteredBooking,
  refundedPaise: number,
  pricePaise: number,
): Promise<Kept> {
  const seat = await tx.appointmentParticipant.findFirst({
    relationLoadStrategy: "join",
    where: { paymentId: payment.id, role: "LEARNER" },
    select: {
      id: true,
      sessionsSold: true,
      cancellationPolicy: POLICY_TERMS_INCLUDE,
    },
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
    Math.floor((pricePaise * notHad) / seat.sessionsSold.length) <=
    refundedPaise + seat.sessionsSold.length;
  if (!leftAt || allReturned) return { uses: kept.size, paidFor: kept.size };
  const shareBps = (s: Session) =>
    Math.round(
      computeRefundPct(
        termsFromPolicyRow(seat.cancellationPolicy),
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

/** What a refund of part of a booking's price may not give back of the limit. `refundedPaise` is all of it so far, and `pricePaise` the price where the booking's own payment is not it. */
export async function usesKept(
  tx: Tx,
  paymentId: string,
  refundedPaise: number,
  pricePaise?: number,
): Promise<Kept> {
  const booking = await readMeteredBooking(tx, { id: paymentId });
  const appointment = booking?.payment.appointment;
  if (!booking || !appointment) return NOTHING_KEPT;
  if (appointment.mentorship) {
    return (await givenBackAtClose(tx, booking)).kept;
  }
  if (appointment.classId) {
    return classSessionsKept(
      tx,
      booking,
      refundedPaise,
      pricePaise ?? booking.payment.amountPaise,
    );
  }
  const now = new Date();
  const held = appointment.occurrences.some((s) => heldOrUndecided(s, now));
  return {
    uses: held || appointment.consultation?.status === "CANCELLED" ? 1 : 0,
    paidFor: held ? 1 : 0,
  };
}
