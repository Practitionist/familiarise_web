import type { Tx } from "@/lib/prisma";
import {
  computeHoldUntil,
  holdHoursFor,
  stampConsultantHolds,
} from "@/lib/payments/payouts/earnings-hold";

/**
 * #1775 C-9 — a paid trial is charged at request, before it is delivered, so
 * its earning is written with holdUntilAt null. Completion starts the hold (the
 * subscription type's hours, the rate card it settles on). Only rows still
 * waiting are stamped, so a replay or a second completer is a no-op.
 */
export async function stampTrialEarningsHold(
  db: Pick<Tx, "expertEarnings" | "organizationEarnings">,
  paymentId: string | null,
  completedAt: Date,
): Promise<void> {
  if (!paymentId) return;
  const holdUntilAt = computeHoldUntil({
    capturedAt: completedAt,
    lastOccurrenceEndsAt: null,
    holdHours: holdHoursFor("MENTORSHIP"),
  });
  const waiting = { paymentId, holdUntilAt: null };
  await stampConsultantHolds(db, waiting, holdUntilAt);
  await db.organizationEarnings.updateMany({
    where: waiting,
    data: { holdUntilAt },
  });
}
