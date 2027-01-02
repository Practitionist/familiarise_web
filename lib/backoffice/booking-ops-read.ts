/**
 * #1771 — what the per-booking Ops actions panel shows: the booking's live
 * sessions with their outcome, and its payments with what was refunded.
 * Read-only; the doors it opens are the existing console routes.
 */

import { asPersonRefunds } from "@/lib/payments/billing/paid-by-member";
import prisma from "@/lib/prisma";
import { RELEASED_PARTICIPANT_STATUSES } from "@/lib/booking/participants";
import {
  readSeatTrails,
  REJOIN_OPENING_REASONS,
} from "@/lib/booking/seat-history";
import { lastRemovalKind } from "@/lib/booking/seat-trail-copy";
import { isCancellableBooking } from "@/lib/booking/transitions";
import { isPriceFreePayment } from "@/lib/payments/funding-rail";
import { REFUND_DOOR_SELECT, refundDoorRefusal } from "./refund-eligibility";
import { CONDUCT_REMOVAL_CATEGORY } from "@/lib/support/case-topic";
import { conductRemovalStands } from "@/lib/support/conduct-removal-state";
import type { BookingOpsView } from "./booking-ops-types";
import {
  PARKED_SESSIONS_COUNT,
  parkedSessionIds,
} from "@/lib/booking/awaiting-decision";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";

export type { BookingOpsView };

const PAYMENTS_SHOWN = 20;

export async function readBookingOps(
  appointmentId: string,
): Promise<BookingOpsView | null> {
  const appt = await prisma.appointment.findUnique({
    relationLoadStrategy: "join",
    where: { id: appointmentId },
    select: {
      id: true,
      appointmentType: true,
      classId: true,
      mentorshipId: true,
      _count: { select: PARKED_SESSIONS_COUNT },
      consultation: { select: { status: true } },
      mentorship: { select: { status: true } },
      webinar: {
        select: {
          status: true,
          webinarPlan: { select: { pricePaise: true } },
        },
      },
      class: {
        select: { status: true, classPlan: { select: { pricePaise: true } } },
      },
      occurrences: {
        where: { deletedAt: null, isTentative: false },
        orderBy: { startsAt: "asc" },
        select: {
          id: true,
          ordinal: true,
          startsAt: true,
          endsAt: true,
          completionStatus: true,
          outcome: true,
        },
      },
      payments: {
        where: { deletedAt: null },
        orderBy: { createdAt: "desc" },
        take: PAYMENTS_SHOWN,
        select: REFUND_DOOR_SELECT,
      },
      participants: {
        where: {
          role: "LEARNER",
          status: { in: RELEASED_PARTICIPANT_STATUSES },
        },
        select: {
          id: true,
          user: { select: { id: true, name: true } },
          removedByUserId: true,
          payment: {
            select: {
              paymentIntent: true,
              amountPaise: true,
              originalAmountPaise: true,
            },
          },
        },
      },
    },
  });
  if (!appt) return null;
  // Only a webinar or class has seats a lift could open; a 1:1 learner row is the booking itself.
  const seats =
    appt.appointmentType === "WEBINAR" || appt.appointmentType === "CLASS"
      ? appt.participants
      : [];
  const trails = await readSeatTrails(
    prisma,
    seats.map((seat) => seat.id),
  );
  const conductStanding = await unmarkedConductRemovals(
    appt.id,
    seats.filter((seat) => !seat.removedByUserId).map((seat) => seat.user.id),
  );
  // Checkout revives a free seat only on an event still free.
  const eventPriced =
    Number(
      appt.webinar?.webinarPlan.pricePaise ??
        appt.class?.classPlan.pricePaise ??
        0,
    ) > 0;
  const decidedCases = await decidedRemovalCases(
    appt.id,
    seats.map((seat) => seat.user.id),
  );
  // A second read only when a session is parked, so each one can say so.
  const parkedIds =
    appt._count.occurrences > 0
      ? await parkedSessionIds(prisma, [appt.id])
      : new Set<string>();
  const payments = await Promise.all(
    appt.payments.map((payment) => asPersonRefunds(prisma, payment)),
  );
  return {
    appointmentId: appt.id,
    type: appt.appointmentType,
    classId: appt.classId,
    mentorshipId: appt.mentorshipId,
    cancellable: isCancellableBooking({
      request: appt.consultation?.status ?? appt.mentorship?.status,
      event: appt.webinar?.status ?? appt.class?.status,
    }),
    sessions: appt.occurrences.map((o) => ({
      id: o.id,
      ordinal: o.ordinal,
      startsAt: o.startsAt.toISOString(),
      endsAt: o.endsAt.toISOString(),
      completionStatus: o.completionStatus,
      outcome: o.outcome,
      parked: parkedIds.has(o.id),
    })),
    payments: payments.map((p) => ({
      id: p.id,
      status: p.paymentStatus,
      amountPaise: Number(p.amountPaise),
      currency: SETTLEMENT_CURRENCY,
      // Only settled refunds read as refunded; PENDING is still in flight.
      refundedPaise: sumRefunds(p.refunds, "SUCCEEDED"),
      pendingRefundPaise: sumRefunds(p.refunds, "PENDING"),
      refundable: refundDoorRefusal(p) === null,
    })),
    removedSeats: seats.flatMap((seat) => {
      const trail = trails.get(seat.id) ?? [];
      const priceFree =
        !!seat.payment &&
        isPriceFreePayment({
          paymentIntent: seat.payment.paymentIntent,
          amountPaise: Number(seat.payment.amountPaise),
          listPricePaise: Number(seat.payment.originalAmountPaise),
        });
      const conduct = conductStanding.has(seat.user.id);
      if (!seat.removedByUserId && !conduct) {
        // An unmarked free seat with no recorded leave or lift waits for a staff lift.
        const latest = trail.at(-1)?.reason;
        const opened =
          latest !== undefined && REJOIN_OPENING_REASONS.includes(latest);
        if (opened || !priceFree) return [];
      }
      let removal: "ORGANISER" | "CONDUCT" | "LEGACY" = "LEGACY";
      if (conduct) removal = "CONDUCT";
      else if (seat.removedByUserId) removal = lastRemovalKind(trail);
      let conductCase: "DECIDED" | "UNDECIDED" | null = null;
      if (removal === "CONDUCT") {
        conductCase = decidedCases.has(seat.user.id) ? "DECIDED" : "UNDECIDED";
      }
      return [
        {
          userId: seat.user.id,
          name: seat.user.name,
          removal,
          paidSeat: !priceFree || eventPriced,
          conductCase,
        },
      ];
    }),
  };
}

/** Learners whose latest conduct removal case on the appointment has a decision. */
async function decidedRemovalCases(
  appointmentId: string,
  userIds: string[],
): Promise<Set<string>> {
  if (userIds.length === 0) return new Set();
  const cases = await prisma.supportCase.findMany({
    where: {
      appointmentId,
      category: CONDUCT_REMOVAL_CATEGORY,
      deletedAt: null,
      requesterUserId: { in: userIds },
    },
    orderBy: { createdAt: "desc" },
    select: {
      requesterUserId: true,
      decisions: { select: { id: true }, take: 1 },
    },
  });
  const latest = new Map<string, boolean>();
  for (const c of cases) {
    if (!latest.has(c.requesterUserId)) {
      latest.set(c.requesterUserId, c.decisions.length > 0);
    }
  }
  return new Set(
    [...latest].filter(([, decided]) => decided).map(([id]) => id),
  );
}

/**
 * Learners on unmarked seats whose conduct removal still stands (one from before
 * the mark existed), by the same rule the lift and the call block read.
 */
async function unmarkedConductRemovals(
  appointmentId: string,
  userIds: string[],
): Promise<Set<string>> {
  if (userIds.length === 0) return new Set();
  const cases = await prisma.supportCase.findMany({
    where: {
      appointmentId,
      category: CONDUCT_REMOVAL_CATEGORY,
      deletedAt: null,
      requesterUserId: { in: userIds },
    },
    select: { requesterUserId: true },
    distinct: ["requesterUserId"],
  });
  const standing = new Set<string>();
  for (const { requesterUserId } of cases) {
    if (await conductRemovalStands(appointmentId, requesterUserId)) {
      standing.add(requesterUserId);
    }
  }
  return standing;
}

function sumRefunds(
  refunds: { amountPaise: bigint | number; status: string }[],
  status: string,
): number {
  return refunds
    .filter((r) => r.status === status)
    .reduce((sum, r) => sum + Number(r.amountPaise), 0);
}
