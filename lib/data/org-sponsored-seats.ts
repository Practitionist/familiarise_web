import type { Prisma } from "@prisma/client";
import prisma from "@/lib/prisma";
import { LIVE_PARTICIPANT_STATUSES } from "@/lib/booking/participants";
import { openIn, readOpenVerdicts } from "@/lib/booking/payer-attendance";
import {
  notOrgFundedLegsWhere,
  orgFundedLegsWhere,
} from "@/lib/payments/org-funded";

/**
 * #1852 decision 3 — the sponsor view. A webinar or class hosted by someone
 * else can seat this org's members on this org's money. Appointments ›
 * Everyone lists those seats and nothing else: the member, the session title,
 * the date and, once it is final, whether they attended. It never names the other attendees, and
 * says nothing about the host beyond the session title (ADR 20: each org sees,
 * pays for and reports on only its own seats).
 *
 * Auth is enforced upstream (`operations.read` on the Everyone tab).
 */

/** A payment the org's own money made: tagged to the org and with a leg on one of its rails. */
export function orgFundedPaymentWhere(orgId: string): Prisma.PaymentWhereInput {
  return { organizationId: orgId, ...orgFundedLegsWhere() };
}

/**
 * A session a member paid for on their own card under the organisation's name,
 * which the organisation pays back outside Familiarise. What its own wallet,
 * invoice or licence paid, and a member's own extra-session charge, are not.
 */
export function memberPaidPaymentWhere(orgId: string) {
  return {
    organizationId: orgId,
    paymentStatus: "SUCCEEDED",
    deletedAt: null,
    parentPaymentId: null,
    ...notOrgFundedLegsWhere(),
  } satisfies Prisma.PaymentWhereInput;
}

/**
 * #1854 (ADR 19) — a webinar or class seat carries the org only when the
 * org's money paid for it; a personal purchase by a member carries none, so
 * the sponsor view never shows it.
 */
export function seatPayerOrganizationId(
  organizationId: string | null,
  orgFunded: boolean,
): string | null {
  return orgFunded ? organizationId : null;
}

export function sponsoredSeatsWhere(
  orgId: string,
): Prisma.AppointmentParticipantWhereInput {
  return {
    organizationId: orgId,
    role: "LEARNER",
    status: { in: LIVE_PARTICIPANT_STATUSES },
    payment: orgFundedPaymentWhere(orgId),
    // Its own members only, including one it has since suspended.
    user: {
      orgMemberships: {
        some: {
          organizationId: orgId,
          status: { in: ["ACTIVE", "SUSPENDED"] },
        },
      },
    },
    appointment: {
      deletedAt: null,
      appointmentType: { in: ["WEBINAR", "CLASS"] },
      // A session this org hosts is already on its own list, with its funded
      // attendees; this read covers the ones hosted elsewhere.
      OR: [{ organizationId: null }, { organizationId: { not: orgId } }],
    },
  };
}

/** Exactly what the sponsor sees about one seat, and nothing more. */
export interface SponsoredSeatRow {
  id: string;
  member: { name: string | null; email: string };
  sessionTitle: string;
  startsAt: string | null;
  /** Null while no session is over yet; `WAITING` until a verdict is final; `NOT_HELD` when every session was voided. */
  attendance: SeatAttendance | null;
}
export type SeatAttendance = "WAITING" | "ATTENDED" | "ABSENT" | "NOT_HELD";

const SEAT_SELECT = {
  id: true,
  userId: true,
  appointmentId: true,
  status: true,
  user: { select: { name: true, email: true } },
  appointment: {
    select: {
      webinar: { select: { webinarPlan: { select: { title: true } } } },
      class: { select: { classPlan: { select: { title: true } } } },
      occurrences: {
        where: {
          deletedAt: null,
          completionStatus: { notIn: ["CANCELLED", "RESCHEDULED"] },
        },
        orderBy: { startsAt: "asc" },
        select: {
          id: true,
          startsAt: true,
          endsAt: true,
          completionStatus: true,
        },
      },
    },
  },
} satisfies Prisma.AppointmentParticipantSelect;

type SeatRecord = Prisma.AppointmentParticipantGetPayload<{
  select: typeof SEAT_SELECT;
}>;

export function toSponsoredSeatRow(
  seat: SeatRecord,
  attendance: SeatAttendance | null,
): SponsoredSeatRow {
  const appt = seat.appointment;
  return {
    id: seat.id,
    member: { name: seat.user.name, email: seat.user.email },
    sessionTitle:
      appt.webinar?.webinarPlan.title ??
      appt.class?.classPlan.title ??
      "Group session",
    startsAt: appt.occurrences[0]?.startsAt.toISOString() ?? null,
    attendance,
  };
}

/** One seat's attendance from its sessions with a final verdict; the rest say only that they wait. */
function seatAttendance(
  seat: SeatRecord,
  open: ReadonlySet<string>,
  joined: ReadonlySet<string>,
  now: Date,
): SeatAttendance | null {
  const { occurrences } = seat.appointment;
  const over = occurrences.filter((o) => o.endsAt <= now);
  const final = over.filter((o) => !open.has(o.id));
  if (final.some((o) => joined.has(`${o.id}:${seat.userId}`))) {
    return "ATTENDED";
  }
  if (open.size > 0) return "WAITING";
  // Attendance records are deleted after three years; the seat keeps its mark.
  if (seat.status === "ATTENDED") return "ATTENDED";
  if (over.length === 0 || over.length < occurrences.length) return null;
  return over.every((o) => o.completionStatus === "VOIDED")
    ? "NOT_HELD"
    : "ABSENT";
}

export async function getOrgSponsoredGroupSeats(
  orgId: string,
  { page = 1, perPage = 20 }: { page?: number; perPage?: number } = {},
): Promise<{ items: SponsoredSeatRow[]; total: number }> {
  const where = sponsoredSeatsWhere(orgId);
  const [total, seats] = await prisma.$transaction([
    prisma.appointmentParticipant.count({ where }),
    prisma.appointmentParticipant.findMany({
      where,
      select: SEAT_SELECT,
      orderBy: { createdAt: "desc" },
      skip: (page - 1) * perPage,
      take: perPage,
    }),
  ]);

  const now = new Date();
  const ids = seats.map((s) => s.appointmentId);
  // Stream's settled record of the sessions' calls, read only for these members on these sessions.
  const [open, joined] =
    seats.length === 0
      ? [new Map<string, ReadonlySet<string>>(), []]
      : await Promise.all([
          readOpenVerdicts(prisma, { id: { in: ids } }, now),
          prisma.meetingPresence.findMany({
            where: {
              meeting: { attendanceSettledAt: { not: null } },
              OR: seats.map((s) => ({
                userId: s.userId,
                occurrence: { appointmentId: s.appointmentId },
              })),
            },
            distinct: ["appointmentOccurrenceId", "userId"],
            select: { userId: true, appointmentOccurrenceId: true },
          }),
        ]);
  const joinedKeys = new Set(
    joined.map((j) => `${j.appointmentOccurrenceId}:${j.userId}`),
  );

  return {
    total,
    items: seats.map((s) =>
      toSponsoredSeatRow(
        s,
        seatAttendance(s, openIn(open, s.appointmentId), joinedKeys, now),
      ),
    ),
  };
}
