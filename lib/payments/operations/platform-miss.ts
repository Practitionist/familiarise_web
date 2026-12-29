/** Why a refund pays: the one session its key names, and whether the expert or the platform's own problem lost it. */
import type {
  OccurrenceCompletionStatus,
  OccurrenceOutcome,
} from "@prisma/client";

import type { Tx } from "@/lib/prisma";
import { incidentSessionOf, ownSessionOf } from "@/lib/booking/class-series";
import { isVerifiedDelivery, sessionsTotalOf } from "@/lib/booking/entitlement";
import { expertAbsentSessionOf } from "@/lib/booking/expert-absent-refund";
import { HOST_ATTRIBUTED_OUTCOMES } from "@/lib/booking/session-outcome";
import { heldSessionsOf } from "@/lib/payments/payouts/held-sessions";
import type { SessionMiss } from "@/lib/payments/payouts/kept-pay";
import { owedKeyBase } from "./owed-refund-failure";

/** What goodwill covered of a refund, as the reversal of the shares names it; the refund's key follows. */
export const GOODWILL_NAME_PREFIX = "goodwill:";
/** An outage's cover key, `outage:<session>`. */
const OUTAGE_COVER_KEY = /^outage:([^:]+)/;

/** The one session a refund key or a goodwill cover's name names, whichever door made it; null for any other. */
export function sessionOf(name: string): string | null {
  const key = name.startsWith(GOODWILL_NAME_PREFIX)
    ? name.slice(GOODWILL_NAME_PREFIX.length)
    : name;
  return (
    ownSessionOf(key)?.occurrenceId ??
    incidentSessionOf(key) ??
    expertAbsentSessionOf(owedKeyBase(key)) ??
    OUTAGE_COVER_KEY.exec(key)?.[1] ??
    null
  );
}

const VERDICT = { completionStatus: true, outcome: true } as const;
const isPlatforms = (session: {
  completionStatus: OccurrenceCompletionStatus;
  outcome: OccurrenceOutcome | null;
}) =>
  session.completionStatus === "VOIDED" &&
  !(session.outcome && HOST_ATTRIBUTED_OUTCOMES.includes(session.outcome));

/** Which of `names` (Refund row ids and goodwill covers) pay for a session ruled lost to the platform as it stands now. */
export async function lostToPlatform(
  tx: Pick<Tx, "appointmentOccurrence" | "refund">,
  names: readonly string[],
): Promise<Set<string>> {
  const isCover = (name: string) => name.startsWith(GOODWILL_NAME_PREFIX);
  const refunds = await tx.refund.findMany({
    where: { id: { in: names.filter((name) => !isCover(name)) } },
    select: { id: true, dedupeKey: true },
  });
  const named = [
    ...names.filter(isCover).map((name) => ({ name, key: name })),
    ...refunds.map((r) => ({ name: r.id, key: r.dedupeKey ?? "" })),
  ].flatMap(({ name, key }) => {
    const occurrenceId = sessionOf(key);
    return occurrenceId ? [{ name, occurrenceId }] : [];
  });
  const sessions = await tx.appointmentOccurrence.findMany({
    where: { id: { in: named.map((n) => n.occurrenceId) } },
    select: { id: true, ...VERDICT },
  });
  const lost = new Set(sessions.filter(isPlatforms).map((s) => s.id));
  return new Set(
    named.filter((n) => lost.has(n.occurrenceId)).map((n) => n.name),
  );
}

/**
 * The miss a refund pays for, read from the session as it is ruled now; null for a session that is not void and for
 * every refund that pays no single session. `lostToPlatformAt` is for a caller that voids the session as a platform
 * problem later in this same transaction.
 */
export async function sessionMissOf(
  tx: Pick<Tx, "appointmentOccurrence" | "payment">,
  paymentId: string,
  dedupeKey: string | null | undefined,
  lostToPlatformAt?: Date,
): Promise<SessionMiss | null> {
  const occurrenceId = dedupeKey ? sessionOf(dedupeKey) : null;
  if (!occurrenceId) return null;
  const session = await tx.appointmentOccurrence.findUnique({
    where: { id: occurrenceId },
    select: {
      appointmentId: true,
      endsAt: true,
      voidedAt: true,
      ...VERDICT,
    },
  });
  const voidedAt = session?.voidedAt ?? lostToPlatformAt;
  if (
    !session ||
    !voidedAt ||
    session.completionStatus === "CANCELLED" ||
    (session.completionStatus !== "VOIDED" && !lostToPlatformAt)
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
          dedupeKey: { not: null },
          status: { in: ["PENDING", "SUCCEEDED"] },
        },
        select: { id: true, dedupeKey: true },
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
  const sameSession = new Set(
    payment.refunds.flatMap((r) =>
      r.dedupeKey && sessionOf(r.dedupeKey) === occurrenceId ? r.id : [],
    ),
  );
  return {
    byPlatform: !!lostToPlatformAt || isPlatforms(session),
    names: (name) => sameSession.has(name) || sessionOf(name) === occurrenceId,
    voidedAt,
    sessionsSold: plan ? sessionsTotalOf(plan) : new Set(sold).size || 1,
    heldBefore,
  };
}
