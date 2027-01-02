/**
 * #1771 K-6 — what a class booking's Ops actions panel shows: the series
 * ledger, the host-cancelled sessions and their make-ups, the reliability
 * flag, and every seat with its own ledger. Read-only; the doors live in
 * app/api/admin/class-series.
 */

import { atSessionPrice } from "@/lib/payments/billing/paid-by-member";
import { seatJoinedAt } from "@/lib/booking/seat-session";
import prisma from "@/lib/prisma";
import {
  refundPaidForPaise,
  seatLedgerFrom,
  seriesLedgerFrom,
  type SessionRefund,
} from "@/lib/booking/class-series";
import { soldClassSize, soldSeatsRead } from "@/lib/booking/class-sold";
import { sessionKeyOccurrence } from "@/lib/booking/session-number-refunds";
import { fundingRailForIntent } from "@/lib/payments/funding-rail";
import { isCancellableBooking } from "@/lib/booking/transitions";
import { isReliabilityClear } from "@/lib/booking/reliability-flag";
import type { ClassSeriesView } from "./class-series-types";

export type { ClassSeriesView };

export const reliabilityCorrelationId = (classId: string) =>
  `class-reliability:${classId}`;

const OCC_SELECT = {
  id: true,
  ordinal: true,
  startsAt: true,
  endsAt: true,
  completionStatus: true,
  movedAt: true,
  hostCancelledAt: true,
  voidedAt: true,
  outcome: true,
  outcomeConfirmedAt: true,
  seatsSettledAt: true,
  deletedAt: true,
} as const;

export async function readClassSeries(
  classId: string,
): Promise<ClassSeriesView | null> {
  const cls = await prisma.class.findUnique({
    relationLoadStrategy: "join",
    where: { id: classId },
    select: {
      id: true,
      status: true,
      classPlan: { select: { title: true, totalSessions: true } },
      appointment: { select: { id: true, participants: soldSeatsRead() } },
    },
  });
  const appointmentId = cls?.appointment?.id;
  if (!cls || !appointmentId) return null;
  const now = new Date();
  const all = await prisma.appointmentOccurrence.findMany({
    where: { appointmentId, isTentative: false },
    orderBy: { startsAt: "asc" },
    select: OCC_SELECT,
  });
  const live = all.filter((o) => !o.deletedAt);
  const N = soldClassSize(
    cls.appointment?.participants ?? [],
    cls.classPlan.totalSessions || live.length,
  );
  const flag = await prisma.systemEvent.findFirst({
    where: { correlationId: reliabilityCorrelationId(classId) },
    orderBy: { createdAt: "desc" },
    select: { createdAt: true, context: true },
  });
  const cleared = !!flag && isReliabilityClear(flag.context);

  const { hostMissAts, ...series } = seriesLedgerFrom({
    N,
    occurrences: live,
    now,
  });
  return {
    classId,
    appointmentId,
    title: cls.classPlan.title,
    status: cls.status,
    cancellable: isCancellableBooking({ event: cls.status }),
    series,
    reliability: {
      active: !!flag && !cleared,
      since: flag && !cleared ? flag.createdAt.toISOString() : null,
    },
    upcoming: live
      .filter((o) => o.completionStatus === "SCHEDULED" && o.startsAt > now)
      .map((o) => ({
        id: o.id,
        ordinal: o.ordinal,
        startsAt: o.startsAt.toISOString(),
      })),
    // #1569 — voided sessions are owed the same make-up or refund.
    cancelledSessions: live
      .filter((o) => o.hostCancelledAt ?? o.voidedAt)
      .map((o) => {
        const makeUp = live.find(
          (m) =>
            m.ordinal === o.ordinal &&
            m.id !== o.id &&
            m.completionStatus !== "CANCELLED" &&
            m.completionStatus !== "VOIDED",
        );
        return {
          id: o.id,
          ordinal: o.ordinal,
          startsAt: o.startsAt.toISOString(),
          hostCancelledAt: (
            (o.hostCancelledAt ?? o.voidedAt) as Date
          ).toISOString(),
          voided: !!o.voidedAt,
          seatsSettledAt: o.seatsSettledAt?.toISOString() ?? null,
          makeUp: makeUp
            ? { id: makeUp.id, startsAt: makeUp.startsAt.toISOString() }
            : null,
        };
      }),
    seats: await readSeats(appointmentId, N, live, now),
  };
}

/** A credit seat's value is the credit it consumed, not its ₹0 amount. */
function seatValuePaise(
  pay: {
    amountPaise: number | bigint;
    creditUsages: { originalAmountPaise: number | bigint }[];
  } | null,
  rail: string | null,
): number {
  if (!pay) return 0;
  if (rail !== "CREDITS") return Number(pay.amountPaise);
  return pay.creditUsages.reduce(
    (s, u) => s + Number(u.originalAmountPaise),
    0,
  );
}

/** What a payment's live refunds returned for its sessions, a hand refund's recorded share included, counted as the session refund doors count it. */
export function sessionRefundedPaise(pay: {
  id: string;
  refunds: readonly SessionRefund[];
}): number {
  const ofSession = (key: string) => sessionKeyOccurrence(key, pay.id) !== null;
  return pay.refunds.reduce(
    (sum, r) => sum + refundPaidForPaise(r, pay.id, ofSession),
    0,
  );
}

async function readSeats(
  appointmentId: string,
  N: number,
  live: Parameters<typeof seatLedgerFrom>[0]["occurrences"],
  now: Date,
): Promise<ClassSeriesView["seats"]> {
  const participants = await prisma.appointmentParticipant.findMany({
    relationLoadStrategy: "join",
    where: { appointmentId, role: "LEARNER" },
    orderBy: { createdAt: "asc" },
    select: {
      userId: true,
      status: true,
      createdAt: true,
      holdStartedAt: true,
      sessionsPurchased: true,
      user: { select: { name: true } },
      payment: {
        select: {
          id: true,
          amountPaise: true,
          paymentIntent: true,
          createdAt: true,
          creditUsages: { select: { originalAmountPaise: true } },
          refunds: {
            where: { status: { in: ["SUCCEEDED", "PENDING"] } },
            select: { dedupeKey: true, amountPaise: true, metadata: true },
          },
        },
      },
    },
  });
  const orders = await atSessionPrice(
    prisma,
    participants.flatMap((p) => p.payment ?? []),
  );
  return participants.map((p) => {
    const pay = orders.find((order) => order.id === p.payment?.id) ?? null;
    const rail = pay ? fundingRailForIntent(pay.paymentIntent) : null;
    const valuePaise = seatValuePaise(pay, rail);
    const joinedAt = seatJoinedAt(p, pay);
    const ledger = seatLedgerFrom({
      N,
      amountPaise: valuePaise,
      joinedAt,
      occurrences: live,
      now,
      sessionsPurchased: p.sessionsPurchased,
    });
    return {
      userId: p.userId,
      name: p.user.name,
      status: p.status,
      paymentId: pay?.id ?? null,
      rail,
      valuePaise,
      unitPaise: Number(ledger.unitPaise),
      delivered: ledger.deliveredHeld,
      held: ledger.heldCount,
      occRefundedPaise: pay ? sessionRefundedPaise(pay) : 0,
    };
  });
}
