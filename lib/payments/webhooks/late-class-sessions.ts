import type { Tx } from "@/lib/prisma";
import { occurrenceRefundKey } from "@/lib/booking/class-sessions";
import { isLiveSession } from "@/lib/booking/misses";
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
};

/**
 * The sold sessions that had started when the gateway took the money, earliest first. Each is judged by checkout's
 * own rule, so one starting at that very instant counts. Throws when a started session's side of it is not proven yet.
 */
export function startedBeforePayment<T extends SessionRow>(
  sessions: readonly T[],
  sold: readonly number[],
  clock: { now: Date; paidAt: CaptureClock["paidAt"] },
): T[] {
  return sessions
    .filter(
      (s) =>
        sold.includes(s.ordinal) &&
        // A cancelled or voided session keeps its own make-up or refund.
        isLiveSession(s) &&
        s.startsAt <= clock.now &&
        s.startsAt <= clock.paidAt(s.startsAt),
    )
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
    select: { id: true, ordinal: true, startsAt: true, completionStatus: true },
  });
  return {
    started: startedBeforePayment(sessions, sold, clock),
    soldCount: sold.length,
  };
}

export type StartedBeforePayment = Awaited<
  ReturnType<typeof seatSessionsStartedBeforePayment>
>;

/**
 * Owes one share for each session that had started, under that session's own key, in the capture's transaction. A
 * payment holds one owed refund at a time: the first is returned to be sent, any other is recorded for an operator.
 */
export async function oweStartedSessions(
  tx: Tx,
  payment: { id: string; amountPaise: number; paymentIntent: string },
  { started, soldCount }: StartedBeforePayment,
): Promise<RefundOwedMarker | null> {
  if (started.length === 0 || isFreeCreditIntent(payment.paymentIntent)) {
    return null;
  }
  // The seat's one-session price, as its refund ledger prices it.
  const amountPaise = Math.floor(payment.amountPaise / soldCount);
  if (amountPaise <= 0) return null;
  const markers = started.map((s) => ({
    paymentId: payment.id,
    amountPaise,
    key: occurrenceRefundKey(s.id, payment.id),
    reason: lateStartedSessionReason(s.ordinal),
  }));
  for (const marker of markers) await stampOwedOrHeld(tx, marker);
  return markers[0];
}
