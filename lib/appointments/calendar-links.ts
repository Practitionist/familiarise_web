// One attendee's add-to-calendar links: a Google template URL and a signed .ics link whose
// HMAC binds appointment, user and purpose; the route re-checks the paid, unrefunded seat on every read.

import { oneAtSessionPrice } from "@/lib/payments/billing/paid-by-member";
import type { Prisma } from "@prisma/client";
import type { Tx } from "@/lib/prisma";
import { isFullyRefundedPurchase } from "@/lib/payments/utils/refund-balance";
import { isDeadOccurrence } from "@/lib/appointments/occurrences";
import { paidParticipant } from "@/lib/booking/participants";
import { getAppUrl } from "@/lib/url";
import { appointmentItemHref } from "@/lib/novu/resolve-href";
import { canSignLinks, safeEquals, signToken } from "@/lib/auth/link-signing";
import { sessionEnd, stamp } from "./ics";

const PURPOSE = "calendar-ics";

export interface CalendarLinks {
  googleUrl: string;
  icsUrl: string;
}

/** The attendee seat a calendar link stands for; the .ics route and the success page both require it. */
export function calendarSeatWhere(
  userId: string,
): Prisma.AppointmentParticipantWhereInput {
  return { ...paidParticipant(userId), role: "LEARNER" };
}

/**
 * The calendar entitlement the .ics route and the success page share: a paid
 * attendee seat whose own payment is not fully refunded (pending or done).
 */
export async function holdsCalendarSeat(
  db: Pick<Tx, "appointmentParticipant" | "overageEvent" | "refund">,
  appointmentId: string,
  userId: string,
): Promise<boolean> {
  const seat = await db.appointmentParticipant.findFirst({
    where: { appointmentId, ...calendarSeatWhere(userId) },
    select: {
      payment: {
        select: {
          id: true,
          amountPaise: true,
          paymentIntent: true,
          refunds: {
            select: { amountPaise: true, status: true, metadata: true },
          },
        },
      },
    },
  });
  if (!seat) return false;
  const payment = await oneAtSessionPrice(db, seat.payment);
  return !payment || !isFullyRefundedPurchase([payment]);
}

/**
 * When a learner's seat on the booking ended by a cancel or its refund, or null. Such a seat may still download the
 * file that takes its sessions out of the calendar again.
 */
export async function calendarSeatEndedAt(
  db: Pick<Tx, "appointmentParticipant">,
  appointmentId: string,
  userId: string,
): Promise<Date | null> {
  const seat = await db.appointmentParticipant.findFirst({
    where: {
      appointmentId,
      userId,
      role: "LEARNER",
      status: { in: ["CANCELLED", "REFUNDED"] },
    },
    select: { updatedAt: true },
  });
  return seat?.updatedAt ?? null;
}

export interface CalendarSession {
  startsAt: Date;
  endsAt: Date | null;
}

/** The earliest live session still ahead of `now`: the one a single-event calendar link names. */
export function nextSessionAhead(
  sessions: ReadonlyArray<
    CalendarSession & {
      completionStatus?: string | null;
      deletedAt?: Date | string | null;
    }
  >,
  now: Date = new Date(),
): CalendarSession | null {
  const next = sessions
    .filter((s) => !isDeadOccurrence(s) && s.startsAt.getTime() > now.getTime())
    .reduce<CalendarSession | null>(
      (best, s) =>
        !best || s.startsAt.getTime() < best.startsAt.getTime() ? s : best,
      null,
    );
  return next ? { startsAt: next.startsAt, endsAt: next.endsAt } : null;
}

/** The one line a calendar entry carries beyond its title and times. */
export function calendarDetails(appointmentId: string): string {
  return `Join from your Familiarise dashboard: ${appointmentItemHref(appointmentId)}`;
}

function calendarToken(appointmentId: string, userId: string): string {
  return signToken(PURPOSE, `${appointmentId}|${userId}`, 0);
}

export function verifyCalendarToken(
  appointmentId: string,
  userId: string,
  token: string,
): boolean {
  return safeEquals(token, () => calendarToken(appointmentId, userId));
}

/** The signed .ics link alone, for a notice that updates an entry: a Google link can only add one. */
export function calendarFileUrl(
  appointmentId: string,
  userId: string,
): string | null {
  if (!canSignLinks()) return null;
  const query = new URLSearchParams({
    u: userId,
    t: calendarToken(appointmentId, userId),
  });
  return `${getAppUrl()}/api/calendar/${encodeURIComponent(appointmentId)}?${query}`;
}

/** Both links for `userId`, or null when links cannot be signed here. */
export function calendarLinks(args: {
  appointmentId: string;
  userId: string;
  title: string;
  startsAt: Date;
  endsAt?: Date | null;
}): CalendarLinks | null {
  const icsUrl = calendarFileUrl(args.appointmentId, args.userId);
  if (!icsUrl) return null;
  const google = new URLSearchParams({
    action: "TEMPLATE",
    text: args.title,
    dates: `${stamp(args.startsAt)}/${stamp(sessionEnd(args.startsAt, args.endsAt ?? null))}`,
    details: calendarDetails(args.appointmentId),
  });
  return {
    googleUrl: `https://calendar.google.com/calendar/render?${google}`,
    icsUrl,
  };
}
