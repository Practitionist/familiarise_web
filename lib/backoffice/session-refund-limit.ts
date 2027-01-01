/**
 * The staff refund limits on a decision about one session: refused before anything changes, and reserved on the door's
 * audit row at what the decision can refund, whenever a job sends it, and the pay a corrected ruling moves. ADMIN is neither priced nor held.
 */
import { z } from "zod";

import prisma, { type Tx } from "@/lib/prisma";
import { BookingRuleError } from "@/lib/booking/booking-rule-error";
import { SessionPayInFlightError } from "@/lib/payments/operations/corrected-fault";
import {
  assertBoundedRefund,
  lockStaffRefunds,
  type RefundCharge,
} from "@/lib/support/money-policy";
import {
  AppointmentBusyError,
  BookingLockUnavailableError,
} from "@/utils/appointmentlock";
import type { OnRollback, OpsActor, RecordOpsIntent } from "./ops-action-log";
import { refusalResponse } from "./ops-refusal";
import { OpsRefusal } from "./ops-refusal-error";
import { sessionLimitCharges } from "./session-refund-charges";
import {
  inDecisionWords,
  moneyActorOf,
  refundTotalPaise,
  reserveStaffRefund,
} from "./staff-refund-reservation";
import { canRefundSession, type SessionDecision } from "./void-word";

export interface DecidedSession {
  occurrenceId: string;
  decision: SessionDecision;
}

const isHeld = (actor: OpsActor, { decision }: DecidedSession) =>
  actor.role === "STAFF" && canRefundSession(decision);

const decidingActor = (actor: OpsActor, session: DecidedSession) => ({
  ...moneyActorOf(actor),
  decidedSessionId: session.occurrenceId,
});

/** The booking the refund lock names; a session that does not exist is the door's own refusal. */
const bookingRefOf = async (
  db: Pick<Tx, "appointmentOccurrence">,
  id: string,
) =>
  (
    await db.appointmentOccurrence.findUnique({
      where: { id },
      select: { appointmentId: true },
    })
  )?.appointmentId ?? id;

const RefusalBody = z.looseObject({ error: z.string(), code: z.string() });

/** The error as a refusal that frees the reservation, when it was decided before the decision committed; null when it may have committed. */
async function releasingRefusal(error: unknown): Promise<OpsRefusal | null> {
  const freed = { reservedPaise: 0 };
  if (
    error instanceof AppointmentBusyError ||
    error instanceof BookingLockUnavailableError
  ) {
    return new OpsRefusal(
      error.code,
      error.message,
      error.httpStatus,
      undefined,
      freed,
    );
  }
  const answer = refusalResponse(error);
  if (!answer || (answer.status >= 500 && !(error instanceof OpsRefusal))) {
    return null;
  }
  const {
    error: message,
    code,
    ...detail
  } = RefusalBody.parse(await answer.json());
  return new OpsRefusal(code, message, answer.status, detail, freed);
}

const inOneOrder = (charges: readonly RefundCharge[]) =>
  charges
    .map((c) => `${c.paymentId}:${c.newPaise}:${c.priorPaise}`)
    .sort((a, b) => a.localeCompare(b))
    .join();

/** Refuses a decision that would no longer move exactly what the limit judged, more or less. */
async function assertPriceUnchanged(
  tx: Tx,
  { occurrenceId, decision }: DecidedSession,
  judged: readonly RefundCharge[],
): Promise<void> {
  const { limited } = await sessionLimitCharges(tx, occurrenceId, decision);
  if (inOneOrder(limited) === inOneOrder(judged)) return;
  throw new OpsRefusal(
    "DECISION_PRICE_CHANGED",
    "What this decision would refund or pay changed since it was checked. Nothing was changed. Open the session again to see it as it is now.",
  );
}

/**
 * Runs a gateway door's session decision inside the staff refund limits; `release` runs after its audit row is final.
 * `decide` must ask `assertInTx`, given for STAFF alone, under its transaction's locks and before it writes.
 */
export async function decideWithinStaffLimit<T>(
  door: { actor: OpsActor; recordIntent: RecordOpsIntent },
  session: DecidedSession,
  decide: (assertInTx?: (tx: Tx) => Promise<void>) => Promise<T>,
): Promise<{ result: T; release?: () => Promise<void> }> {
  if (!isHeld(door.actor, session)) return { result: await decide() };
  const { charges, release } = await reserveStaffRefund(
    {
      actor: decidingActor(door.actor, session),
      bookingRef: await bookingRefOf(prisma, session.occurrenceId),
      recordIntent: door.recordIntent,
    },
    () =>
      prisma.$transaction(
        async (tx) =>
          (
            await sessionLimitCharges(
              tx,
              session.occurrenceId,
              session.decision,
            )
          ).limited,
      ),
  ).catch((error: unknown) => {
    throw inDecisionWords(error);
  });
  try {
    const result = await decide((tx) =>
      assertPriceUnchanged(tx, session, charges),
    );
    return { result, release };
  } catch (error) {
    const refusal = await releasingRefusal(error);
    if (!refusal) throw error;
    await release();
    throw refusal;
  }
}

/**
 * The same for a door whose audit row commits with its decision: priced and refused on that transaction, which also
 * writes `reservedPaise` on the row. `release` runs after the commit; a transaction that fails runs it itself.
 */
export async function holdSessionDecision(
  tx: Tx,
  door: { actor: OpsActor; onRollback: OnRollback },
  session: DecidedSession,
): Promise<{ reservedPaise?: number; release: () => Promise<void> }> {
  if (!isHeld(door.actor, session)) return { release: () => Promise.resolve() };
  const staff = decidingActor(door.actor, session);
  const release = await lockStaffRefunds(
    staff,
    await bookingRefOf(tx, session.occurrenceId),
  );
  door.onRollback(release);
  const { limited: charges } = await sessionLimitCharges(
    tx,
    session.occurrenceId,
    session.decision,
  );
  await assertBoundedRefund(tx, staff, charges).catch((error: unknown) => {
    throw inDecisionWords(error);
  });
  return { reservedPaise: refundTotalPaise(charges), release };
}

/** What a decision can refund, and why this operator may not take it; for the dialogs, which change nothing. */
export async function previewSessionDecision(
  actor: OpsActor,
  session: DecidedSession,
): Promise<{ refundPaise: number; refusal: string | null }> {
  try {
    return await prisma.$transaction(async (tx) => {
      const { refunds, limited } = await sessionLimitCharges(
        tx,
        session.occurrenceId,
        session.decision,
      );
      const refusal = await assertBoundedRefund(
        tx,
        decidingActor(actor, session),
        limited,
      ).then(
        () => null,
        (error: unknown) => {
          const refused = inDecisionWords(error);
          if (refused instanceof OpsRefusal) return refused.message;
          throw refused;
        },
      );
      return { refundPaise: refundTotalPaise(refunds), refusal };
    });
  } catch (error) {
    // A seat with no record of what it bought, or pay still on its way to the bank: the door refuses the same way.
    if (
      error instanceof BookingRuleError ||
      error instanceof SessionPayInFlightError
    ) {
      return { refundPaise: 0, refusal: error.message };
    }
    throw error;
  }
}
