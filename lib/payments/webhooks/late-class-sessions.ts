import type { Tx } from "@/lib/prisma";
import { occurrenceRefundKey } from "@/lib/booking/class-sessions";
import { isLiveSession, missedAt } from "@/lib/booking/misses";
import { sessionPrices } from "@/lib/booking/class-series";
import { isFreeCreditIntent } from "@/lib/payments/funding-rail";
import { lateStartedSessionReason } from "@/lib/payments/operations/refund-cause";
import {
  stampOwedOrHeld,
  type RefundOwedMarker,
} from "@/lib/payments/operations/refund-owed";
import type { CaptureClock } from "./capture-time";

type SessionRow = {
  ordinal: number;
  startsAt: Date;
  completionStatus: string;
  hostCancelledAt: Date | null;
  voidedAt: Date | null;
};

/** Whether the session stood at `at`: it is live, or it was cancelled or voided only afterwards. */
const stoodAt = (s: SessionRow, at: Date) => {
  const lostAt = missedAt(s);
  return isLiveSession(s) || (lostAt !== null && lostAt > at);
};

/** The class's sessions as they stood when the gateway took the money: one cancelled or voided only afterwards is live again. */
export function sessionsAtCapture<
  T extends SessionRow & {
    seatsSettledAt: Date | null;
    outcome: string | null;
    outcomeConfirmedAt: Date | null;
  },
>(
  sessions: readonly T[],
  clock: { now: Date; paidAt?: CaptureClock["paidAt"] },
) {
  return sessions.map((s) =>
    s.startsAt <= clock.now &&
    !isLiveSession(s) &&
    missedAt(s) !== null &&
    clock.paidAt &&
    stoodAt(s, clock.paidAt(s.startsAt))
      ? {
          ...s,
          completionStatus: "SCHEDULED",
          hostCancelledAt: null,
          voidedAt: null,
          seatsSettledAt: null,
          outcome: null,
          outcomeConfirmedAt: null,
        }
      : s,
  );
}

/**
 * The sold sessions that had started when the gateway took the money, earliest first. Each is judged by checkout's
 * own rule, so one starting at that very instant counts, and by its state then: a session lost earlier keeps its own
 * make-up or refund, and one voided later had started all the same. Throws when a started session's side of it is not proven yet.
 */
export function startedBeforePayment<T extends SessionRow>(
  sessions: readonly T[],
  sold: readonly number[],
  clock: { now: Date; paidAt: CaptureClock["paidAt"] },
): T[] {
  return sessions
    .filter((s) => {
      if (!sold.includes(s.ordinal) || s.startsAt > clock.now) return false;
      if (!isLiveSession(s) && missedAt(s) === null) return false;
      const paidAt = clock.paidAt(s.startsAt);
      return s.startsAt <= paidAt && stoodAt(s, paidAt);
    })
    .sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
}

/** The sold sessions of a seat just confirmed after its hold lapsed that had started before its payment. */
export async function seatSessionsStartedBeforePayment(
  tx: Pick<Tx, "appointmentParticipant" | "appointmentOccurrence">,
  seat: { appointmentId: string; userId: string },
  clock: { now: Date; paidAt: CaptureClock["paidAt"] },
) {
  const row = await tx.appointmentParticipant.findFirst({
    where: seat,
    select: { sessionsSold: true },
  });
  const sold = row?.sessionsSold ?? [];
  const sessions = await tx.appointmentOccurrence.findMany({
    where: {
      appointmentId: seat.appointmentId,
      ordinal: { in: sold },
      deletedAt: null,
    },
    select: {
      id: true,
      ordinal: true,
      startsAt: true,
      completionStatus: true,
      hostCancelledAt: true,
      voidedAt: true,
    },
  });
  return {
    started: startedBeforePayment(sessions, sold, clock),
    sold,
  };
}

/** The started sessions, and every number the seat was sold, over which its price is shared. */
export type StartedBeforePayment = {
  started: readonly { id: string; ordinal: number }[];
  sold: readonly number[];
};

/**
 * Owes one share for each session that had started, under that session's own key, in the capture's transaction. A
 * payment holds one owed refund at a time: the first is returned to be sent, any other is recorded for an operator.
 */
export async function oweStartedSessions(
  tx: Tx,
  payment: { id: string; amountPaise: number; paymentIntent: string },
  { started, sold }: StartedBeforePayment,
): Promise<RefundOwedMarker | null> {
  if (started.length === 0 || isFreeCreditIntent(payment.paymentIntent)) {
    return null;
  }
  const prices = sessionPrices(payment.amountPaise, sold);
  const markers = started
    .map((s) => ({
      paymentId: payment.id,
      amountPaise: prices.get(s.ordinal) ?? 0,
      key: occurrenceRefundKey(s.id, payment.id),
      reason: lateStartedSessionReason(s.ordinal),
    }))
    .filter((marker) => marker.amountPaise > 0);
  for (const marker of markers) await stampOwedOrHeld(tx, marker);
  return markers[0] ?? null;
}
