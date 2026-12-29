/** What one session is worth when a plan has closed and that session alone is refunded: every door that prices one asks here. */
import type { Prisma } from "@prisma/client";

import { sessionShareOf } from "./entitlement";
import { voidFinalAt } from "./misses";

export const PLAN_SESSION_SELECT = {
  id: true,
  startsAt: true,
  completionStatus: true,
  voidedAt: true,
  outcome: true,
  outcomeConfirmedAt: true,
  isTentative: true,
  deletedAt: true,
} satisfies Prisma.AppointmentOccurrenceSelect;
type PricedSession = Prisma.AppointmentOccurrenceGetPayload<{
  select: typeof PLAN_SESSION_SELECT;
}>;

/** Whether the plan's close at `closedAt` kept the session's money: it ran, or its void was not final yet. */
const keptByClose = (s: PricedSession, closedAt: Date | null): boolean => {
  const finalAt = s.completionStatus === "VOIDED" ? voidFinalAt(s) : null;
  return !finalAt || !closedAt || finalAt > closedAt;
};

/**
 * The floor of the price over the sessions sold, and on the last session the close kept the rounding remainder too, so
 * all of them refunded one by one return exactly what was paid. The caller caps it at the payment's balance. Pure.
 */
export function planSessionPaise(args: {
  amountPaise: number;
  sessionsTotal: number;
  sessionId: string;
  sessions: readonly PricedSession[];
  closedAt: Date | null;
}): number {
  const { amountPaise, sessionsTotal, sessionId } = args;
  const unit = sessionShareOf(amountPaise, 1, sessionsTotal);
  if (unit === 0) return 0;
  const [last] = args.sessions
    .filter(
      (s) =>
        !s.isTentative &&
        !s.deletedAt &&
        s.completionStatus !== "CANCELLED" &&
        s.completionStatus !== "RESCHEDULED" &&
        (s.id === sessionId || keptByClose(s, args.closedAt)),
    )
    .sort(
      (a, b) =>
        b.startsAt.getTime() - a.startsAt.getTime() || (a.id < b.id ? 1 : -1),
    );
  return last?.id === sessionId ? unit + (amountPaise % sessionsTotal) : unit;
}
