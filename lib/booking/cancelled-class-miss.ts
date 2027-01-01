/**
 * A session of a class that was cancelled after it ended, then judged expert absent or cut short: no make-up can come,
 * so a person decides each seat's share of it. Nothing is ever refunded here. One row per payment waits in Refunds →
 * Needs human and holds that payment's earnings; a seat paid in credit gets its partial-credit item instead.
 */
import { z } from "zod";

import type { Tx } from "@/lib/prisma";
import {
  recordSystemEvent,
  recordSystemEventsTx,
} from "@/lib/enterprise/system-events";
import { withdrawCreditItemsTx } from "@/lib/payments/operations/partial-credit";
import { UNRECORDED_SHARE_CLOSED_PREFIX } from "@/lib/payments/operations/refund-purpose";
import {
  hostMissSchema,
  missedSessionRowKey,
  missedSessionRowMessage,
  missedSessionRowOccurrenceKey,
  missedSessionRowSchema,
  PAYMENT_MONEY_SELECT,
  paymentMoney,
  PERSON_SIZES_NOTE,
  type MissedSessionRow,
} from "@/lib/payments/operations/seat-share-row";
import { atSessionPrice } from "@/lib/payments/billing/paid-by-member";
import {
  holdForPersonsAnswer,
  releasePaymentHolds,
} from "@/lib/payments/payouts/payment-hold";
import { expertAbsentRefundKey } from "./expert-absent-refund";
import { classCancellation, releasedSeatsOwed } from "./released-seat-outage";
import { SESSION_HOSTS_SELECT, sessionHostUserIds } from "./session-hosts";
import { presentMinutes } from "./session-outcome";

/** The close of a row that the session's own later verdict answered; a person's close says otherwise. */
const WITHDRAWN = "OUTCOME_CHANGED";
const withdrawnSchema = z.object({ outcome: z.literal(WITHDRAWN) });

const SESSION_SELECT = {
  id: true,
  appointmentId: true,
  ordinal: true,
  startsAt: true,
  endsAt: true,
  completionStatus: true,
  outcome: true,
  outcomeConfirmedAt: true,
  voidedAt: true,
  appointment: { select: { classId: true } },
} as const;

/** Who cancelled the class, as the row names them. */
async function cancelledBy(
  tx: Tx,
  actorUserId: string | null,
  ownerUserId: string | undefined,
): Promise<string> {
  if (!actorUserId) return "the platform";
  if (actorUserId === ownerUserId) return "the expert";
  const actor = await tx.user.findUnique({
    where: { id: actorUserId },
    select: { role: true },
  });
  return actor?.role === "ADMIN" || actor?.role === "STAFF"
    ? "staff"
    : "another user";
}

/** Minutes the expert's side was in the room inside the booked time; null when no attendance is recorded. */
async function hostMinutesOf(
  tx: Tx,
  session: { id: string; startsAt: Date; endsAt: Date },
  hostUserIds: string[],
): Promise<number | null> {
  const meeting = await tx.meeting.findUnique({
    where: { appointmentOccurrenceId: session.id },
    select: { attendanceSettledAt: true },
  });
  if (!meeting?.attendanceSettledAt) return null;
  const stays = await tx.meetingPresence.findMany({
    where: {
      appointmentOccurrenceId: session.id,
      userId: { in: hostUserIds },
    },
    select: { userId: true, joinedAt: true, leftAt: true },
  });
  return presentMinutes(stays, session.startsAt, session.endsAt);
}

/** The session's rows that no refund and no close answered yet. */
async function openRowsOf(tx: Tx, occurrenceId: string) {
  const events = await tx.systemEvent.findMany({
    where: {
      correlationId: {
        startsWith: missedSessionRowOccurrenceKey(occurrenceId),
      },
    },
    select: { id: true, correlationId: true, context: true },
  });
  const rows = events.flatMap((e) => {
    const row = missedSessionRowSchema.safeParse(e.context);
    return row.success && e.correlationId
      ? [
          {
            id: e.id,
            paymentId: row.data.paymentId,
            holdRef: e.correlationId,
            refundKey: expertAbsentRefundKey(occurrenceId, row.data.paymentId),
          },
        ]
      : [];
  });
  if (rows.length === 0) return { open: [], answered: new Set<string>() };
  const refunds = await tx.refund.findMany({
    where: {
      dedupeKey: { in: rows.map((r) => r.refundKey) },
      status: { in: ["PENDING", "SUCCEEDED"] },
    },
    select: { dedupeKey: true },
  });
  const closes = await tx.systemEvent.findMany({
    where: {
      correlationId: {
        in: rows.map((r) => `${UNRECORDED_SHARE_CLOSED_PREFIX}${r.id}`),
      },
    },
    select: { correlationId: true, context: true },
  });
  const refunded = new Set(refunds.map((r) => r.dedupeKey));
  const closeOf = (id: string) =>
    closes.find(
      (c) => c.correlationId === `${UNRECORDED_SHARE_CLOSED_PREFIX}${id}`,
    );
  return {
    open: rows.filter((r) => !refunded.has(r.refundKey) && !closeOf(r.id)),
    /** The payments a person already answered for this session, by a refund or "nothing owed". */
    answered: new Set(
      rows
        .filter((r) => {
          const close = closeOf(r.id);
          return (
            refunded.has(r.refundKey) ||
            (close && !withdrawnSchema.safeParse(close.context).success)
          );
        })
        .map((r) => r.paymentId),
    ),
  };
}

/** Closes the session's open questions: a later verdict no longer blames the expert, or the outage's own refund pays it. */
async function withdrawRows(
  tx: Tx,
  open: Awaited<ReturnType<typeof openRowsOf>>["open"],
): Promise<void> {
  for (const row of open) {
    await recordSystemEvent({
      db: tx,
      strict: true,
      category: "PAYMENT",
      severity: "INFO",
      message: `Payment ${row.paymentId}: the session's outcome changed, so its share is no longer a person's to decide`,
      context: { rowId: row.id, paymentId: row.paymentId, outcome: WITHDRAWN },
      correlationId: `${UNRECORDED_SHARE_CLOSED_PREFIX}${row.id}`,
    });
  }
  await releasePaymentHolds(
    tx,
    open.map((r) => r.paymentId),
    open.map((r) => r.holdRef),
    null,
  );
}

/**
 * In the transaction that writes or confirms a class session's verdict, after that write: leaves each seat's share to a
 * person when the class was cancelled and the confirmed verdict blames the expert, and withdraws the open questions of a
 * session whose verdict no longer does. The caller holds the class's payments (`lockBookingPayments`).
 */
export async function settleCancelledClassMissTx(
  tx: Tx,
  occurrenceId: string,
): Promise<void> {
  const session = await tx.appointmentOccurrence.findUnique({
    where: { id: occurrenceId },
    relationLoadStrategy: "join",
    select: SESSION_SELECT,
  });
  if (!session?.appointment.classId) return;
  const cancelled = await classCancellation(tx, session.appointmentId);
  if (!cancelled) return;
  const { open, answered } = await openRowsOf(tx, occurrenceId);
  const miss = hostMissSchema.safeParse(session.outcome);
  if (
    !miss.success ||
    session.completionStatus !== "VOIDED" ||
    session.outcomeConfirmedAt === null
  ) {
    await withdrawRows(tx, open);
    // An outage still owes a credit seat the same return, so its item stands.
    if (session.completionStatus !== "VOIDED") {
      await withdrawCreditItemsTx(tx, session.appointmentId, occurrenceId);
    }
    return;
  }
  const owed = (await releasedSeatsOwed(tx, session)).filter(
    (share) => !answered.has(share.paymentId),
  );
  if (owed.length === 0) return;
  const booking = await tx.appointment.findUniqueOrThrow({
    where: { id: session.appointmentId },
    relationLoadStrategy: "join",
    select: SESSION_HOSTS_SELECT,
  });
  const hosts = sessionHostUserIds(booking, session);
  const facts = {
    classId: session.appointment.classId,
    occurrenceId,
    outcome: miss.data,
    startsAt: session.startsAt.toISOString(),
    endsAt: session.endsAt.toISOString(),
    hostMinutes: await hostMinutesOf(tx, session, hosts),
    cancelledAt: cancelled.at?.toISOString() ?? null,
    cancelledBy: await cancelledBy(tx, cancelled.actorUserId, hosts[0]),
  };
  const orders = await tx.payment.findMany({
    where: { id: { in: owed.map((s) => s.paymentId) } },
    relationLoadStrategy: "join",
    select: PAYMENT_MONEY_SELECT,
  });
  const payments = await atSessionPrice(tx, orders);
  const rows = owed.flatMap(({ paymentId, amountPaise }) => {
    const payment = payments.find((p) => p.id === paymentId);
    if (!payment) return [];
    const money = paymentMoney(payment);
    const row: MissedSessionRow = {
      ...facts,
      paymentId,
      sharePaise: amountPaise,
      refundIds: money.refunds.map((r) => r.id),
    };
    return [
      {
        category: "PAYMENT" as const,
        severity: "WARN" as const,
        message: missedSessionRowMessage(row, money),
        context: row,
        correlationId: missedSessionRowKey(occurrenceId, paymentId),
      },
    ];
  });
  // A later ruling's row replaces the one still open, with the verdict it now stands on.
  if (open.length > 0) {
    await tx.systemEvent.deleteMany({
      where: { id: { in: open.map((r) => r.id) } },
    });
  }
  await recordSystemEventsTx(tx, rows);
  await holdForPersonsAnswer(
    tx,
    rows.map((r) => ({
      paymentId: r.context.paymentId,
      sourceRef: r.correlationId,
      note: PERSON_SIZES_NOTE,
    })),
  );
}
