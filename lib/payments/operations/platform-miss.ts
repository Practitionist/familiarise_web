/** Why a refund pays: the session its key names, when that session was voided for a cause that is not the expert's. */
import type { Tx } from "@/lib/prisma";
import { incidentSessionOf, ownSessionOf } from "@/lib/booking/class-series";
import { isVerifiedDelivery, sessionsTotalOf } from "@/lib/booking/entitlement";
import { expertAbsentSessionOf } from "@/lib/booking/expert-absent-refund";
import { HOST_ATTRIBUTED_OUTCOMES } from "@/lib/booking/session-outcome";
import { heldSessionsOf } from "@/lib/payments/payouts/held-sessions";
import type { PlatformMiss } from "@/lib/payments/payouts/kept-pay";
import { owedKeyBase } from "./owed-refund-failure";

/** The one session a refund key names, whichever door made it; null for any other key. */
const sessionOf = (key: string): string | null =>
  ownSessionOf(key)?.occurrenceId ??
  incidentSessionOf(key) ??
  expertAbsentSessionOf(owedKeyBase(key));

/**
 * The miss a refund pays for, read from the session as it is ruled now; null for a session the expert missed or cut
 * short, and for every refund that pays no single session: those take sent pay back from later payouts.
 */
export async function platformMissOf(
  tx: Pick<Tx, "appointmentOccurrence" | "payment">,
  paymentId: string,
  dedupeKey: string | null | undefined,
): Promise<PlatformMiss | null> {
  const occurrenceId = dedupeKey ? sessionOf(dedupeKey) : null;
  if (!occurrenceId) return null;
  const session = await tx.appointmentOccurrence.findUnique({
    where: { id: occurrenceId },
    select: {
      appointmentId: true,
      endsAt: true,
      completionStatus: true,
      voidedAt: true,
      outcome: true,
    },
  });
  if (
    session?.completionStatus !== "VOIDED" ||
    !session.voidedAt ||
    (session.outcome && HOST_ATTRIBUTED_OUTCOMES.includes(session.outcome))
  ) {
    return null;
  }
  const occurrences = await tx.appointmentOccurrence.findMany({
    where: { appointmentId: session.appointmentId },
    select: {
      id: true,
      ordinal: true,
      endsAt: true,
      completionStatus: true,
      isTentative: true,
      deletedAt: true,
    },
  });
  const payment = await tx.payment.findUniqueOrThrow({
    relationLoadStrategy: "join",
    where: { id: paymentId },
    select: {
      refunds: {
        where: {
          dedupeKey: { startsWith: "occ:" },
          status: { in: ["PENDING", "SUCCEEDED"] },
        },
        select: { dedupeKey: true },
      },
      appointmentParticipants: {
        where: { role: "LEARNER" },
        orderBy: { id: "asc" },
        select: { sessionsSold: true },
      },
      appointment: {
        select: {
          mentorship: {
            select: {
              sessionsTotal: true,
              mentorshipPlan: { select: { totalSessions: true } },
            },
          },
        },
      },
    },
  });
  const sold = payment.appointmentParticipants[0]?.sessionsSold ?? [];
  const plan = payment.appointment?.mentorship;
  const endedBefore = (end: Date) => end < session.endsAt;
  const heldBefore =
    sold.length > 0
      ? heldSessionsOf({
          sessionsSold: sold,
          occurrences,
          refundKeys: payment.refunds.flatMap((r) => r.dedupeKey ?? []),
        }).ends.filter(endedBefore).length
      : occurrences.filter(
          (o) =>
            !o.isTentative && isVerifiedDelivery(o) && endedBefore(o.endsAt),
        ).length;
  return {
    voidedAt: session.voidedAt,
    sessionsSold: plan ? sessionsTotalOf(plan) : new Set(sold).size || 1,
    heldBefore,
  };
}
