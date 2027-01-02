import type { Prisma } from "@prisma/client";
import type { z } from "zod";

import { liveOccurrenceWhere } from "@/lib/appointments/occurrences";
import { accountStatusOf } from "@/lib/backoffice/account-status";
import { OPEN_ERASURE_WHERE } from "@/lib/backoffice/queue-predicates";
import { readUser360Expert } from "@/lib/backoffice/user-360-expert";
import {
  USER_360_ROWS,
  type User360Section,
  type USER_360_SECTION_SCHEMAS,
} from "@/lib/backoffice/user-360-schemas";
import { liveParticipant } from "@/lib/booking/participants";
import { BOOKING_TITLE_SELECT, bookingTitleOf } from "@/lib/data/booking-title";
import { toPlain } from "@/lib/data/serialize";
import { findUserIssues } from "@/lib/observability/sentry-issues";
import {
  SETTLEMENT_CURRENCY,
  withSettlementCurrency,
} from "@/lib/payments/settlement-currency";
import prisma from "@/lib/prisma";
import { CASE_OPEN_WHERE } from "@/lib/support/inbox-query";

/**
 * User 360: one person across every back-office queue. The header and the
 * Overview are one joined read; every other tab is read when it is opened,
 * ten rows, newest first with an id tie-break.
 */

const TAKE = USER_360_ROWS;
const newestFirst = [{ createdAt: "desc" as const }, { id: "asc" as const }];

type SectionBody<S extends User360Section> = z.input<
  (typeof USER_360_SECTION_SCHEMAS)[S]
>;

/** A seat the person still holds on a booking with a session yet to start. */
function upcomingSeatWhere(now: Date): Prisma.AppointmentParticipantWhereInput {
  return {
    ...liveParticipant(),
    appointment: {
      deletedAt: null,
      occurrences: { some: { ...liveOccurrenceWhere, startsAt: { gt: now } } },
    },
  };
}

/** The header and the Overview tab: the profile, its counts and the last payment, in one joined read. */
export async function readUser360(userId: string, now: Date = new Date()) {
  const found = await prisma.user.findUnique({
    relationLoadStrategy: "join",
    where: { id: userId },
    select: {
      id: true,
      name: true,
      email: true,
      phone: true,
      image: true,
      role: true,
      onboardingCompleted: true,
      createdAt: true,
      city: true,
      country: true,
      banned: true,
      banReason: true,
      banExpires: true,
      erasedAt: true,
      expertProfile: {
        select: { id: true, headline: true, verificationStatus: true },
      },
      learnerProfile: { select: { id: true } },
      staffProfile: { select: { id: true, department: true, position: true } },
      orgMemberships: {
        take: TAKE,
        orderBy: [{ createdAt: "desc" }, { id: "asc" }],
        select: {
          role: true,
          status: true,
          organization: { select: { id: true, name: true } },
        },
      },
      erasureRequests: {
        where: OPEN_ERASURE_WHERE,
        orderBy: [{ requestedAt: "desc" }, { id: "asc" }],
        take: 1,
        select: { id: true },
      },
      payments: {
        orderBy: newestFirst,
        take: 1,
        select: {
          id: true,
          amountPaise: true,
          paymentStatus: true,
          createdAt: true,
        },
      },
      _count: {
        select: {
          supportCasesRequested: { where: CASE_OPEN_WHERE },
          appointmentParticipations: { where: upcomingSeatWhere(now) },
        },
      },
    },
  });
  if (!found) return null;
  const { erasureRequests, payments, _count, ...profile } = found;
  const lastPayment = payments[0];

  // toPlain: the payment row carries the result extension's symbols, and the
  // page hands this to client components.
  return toPlain({
    profile,
    status: accountStatusOf(
      {
        banned: profile.banned,
        banExpires: profile.banExpires,
        erasedAt: profile.erasedAt,
        erasurePending: erasureRequests.length > 0,
      },
      now,
    ),
    overview: {
      openCases: _count.supportCasesRequested,
      upcomingBookings: _count.appointmentParticipations,
      lastPayment: lastPayment ? withSettlementCurrency(lastPayment) : null,
    },
  });
}

export type User360 = NonNullable<Awaited<ReturnType<typeof readUser360>>>;

async function readBookings(userId: string): Promise<SectionBody<"bookings">> {
  const rows = await prisma.appointmentParticipant.findMany({
    relationLoadStrategy: "join",
    where: { userId },
    orderBy: newestFirst,
    take: TAKE,
    select: {
      id: true,
      role: true,
      status: true,
      payment: { select: { amountPaise: true } },
      appointment: {
        select: {
          ...BOOKING_TITLE_SELECT,
          occurrences: {
            where: { deletedAt: null },
            orderBy: [{ startsAt: "asc" }, { id: "asc" }],
            take: 1,
            select: { startsAt: true },
          },
        },
      },
    },
  });
  return {
    rows: rows.map((row) => ({
      id: row.id,
      appointmentId: row.appointment.id,
      title: bookingTitleOf(row.appointment),
      type: row.appointment.appointmentType,
      role: row.role,
      status: row.status,
      sessionAt: row.appointment.occurrences[0]?.startsAt.toISOString() ?? null,
      amountPaise: row.payment ? Number(row.payment.amountPaise) : null,
      currency: row.payment ? SETTLEMENT_CURRENCY : null,
    })),
  };
}

async function readPayments(userId: string): Promise<SectionBody<"payments">> {
  const rows = await prisma.payment.findMany({
    where: { userId },
    orderBy: newestFirst,
    take: TAKE,
    select: {
      id: true,
      amountPaise: true,
      paymentStatus: true,
      paymentGateway: true,
      paymentMethod: true,
      createdAt: true,
    },
  });
  return {
    rows: rows.map((row) => ({
      id: row.id,
      amountPaise: Number(row.amountPaise),
      currency: SETTLEMENT_CURRENCY,
      paymentStatus: row.paymentStatus,
      paymentGateway: row.paymentGateway,
      paymentMethod: row.paymentMethod,
      createdAt: row.createdAt.toISOString(),
    })),
  };
}

async function readCases(userId: string): Promise<SectionBody<"cases">> {
  const rows = await prisma.supportCase.findMany({
    where: { requesterUserId: userId, deletedAt: null },
    orderBy: newestFirst,
    take: TAKE,
    select: {
      id: true,
      referenceNumber: true,
      title: true,
      status: true,
      priority: true,
      createdAt: true,
    },
  });
  return {
    rows: rows.map((row) => ({
      ...row,
      createdAt: row.createdAt.toISOString(),
    })),
  };
}

async function readReports(userId: string): Promise<SectionBody<"reports">> {
  const rows = await prisma.moderationReport.findMany({
    where: { targetUserId: userId },
    orderBy: newestFirst,
    take: TAKE,
    select: {
      id: true,
      type: true,
      status: true,
      reason: true,
      createdAt: true,
    },
  });
  return {
    rows: rows.map((row) => ({
      ...row,
      createdAt: row.createdAt.toISOString(),
    })),
  };
}

/** Unresolved issues attributed to the person; the lookup swallows its own errors. */
async function readErrors(userId: string): Promise<SectionBody<"errors">> {
  const { configured, issues } = await findUserIssues({ userId });
  return { configured, issues: issues ?? [] };
}

const SECTION_READERS: {
  [S in User360Section]: (userId: string) => Promise<SectionBody<S> | null>;
} = {
  bookings: readBookings,
  payments: readPayments,
  cases: readCases,
  reports: readReports,
  expert: readUser360Expert,
  errors: readErrors,
};

/** One tab's body; null when the person has no such section. */
export function readUser360Section<S extends User360Section>(
  userId: string,
  section: S,
): Promise<SectionBody<S> | null> {
  return SECTION_READERS[section](userId);
}
