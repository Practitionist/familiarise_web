import type { Prisma } from "@prisma/client";
import { z } from "zod";
import type { PrismaLike } from "@/lib/prisma";
import {
  incidentSessionOf,
  refundPaidForPaise,
  type SessionRefund,
} from "./class-series";
import { LIVE_PARTICIPANT_STATUSES } from "./participants";
import { SESSION_REFUND_FAILED_PREFIX } from "@/lib/payments/operations/owed-refund-failure";

const SESSION_KEY = /^occ:([^:]+):pay:([^:]+)$/;
const keyBase = (key: string) => key.split(":restored:")[0];

/** The occurrence a refund key of this payment returns one session for: its own session key or an incident's; else null. */
export function sessionKeyOccurrence(
  key: string,
  paymentId: string,
): string | null {
  const base = key.split(":restored:")[0];
  const own = SESSION_KEY.exec(base);
  if (own) return own[2] === paymentId ? own[1] : null;
  return incidentSessionOf(base);
}

/** A payment's owed marker and live refunds, as {@link paymentReturnsSession} reads them. */
export const SESSION_RETURNS_SELECT = {
  refundOwedKey: true,
  refunds: {
    where: { status: { notIn: ["FAILED", "CANCELLED"] } },
    select: { dedupeKey: true, amountPaise: true, metadata: true },
  },
} satisfies Prisma.PaymentSelect;

/**
 * Whether the payment already got back, or still owes, its class session number `ordinal`: a live refund, the part of
 * a hand refund recorded for it, or its owed marker, under the key of any occurrence that ever carried that number,
 * the original and every make-up alike. `exceptKey`, the asking door's own key, is left out so its retry replays.
 */
export async function sessionNumberRefunded(
  db: PrismaLike,
  args: {
    appointmentId: string;
    paymentId: string;
    ordinal: number;
    exceptKey?: string;
    /** The asking refund is the drive of the owed marker under `exceptKey`. */
    drivesMarker?: boolean;
  },
): Promise<boolean> {
  const carriers = await db.appointmentOccurrence.findMany({
    where: { appointmentId: args.appointmentId, ordinal: args.ordinal },
    select: { id: true },
  });
  const payment = await db.payment.findUnique({
    where: { id: args.paymentId },
    select: SESSION_RETURNS_SELECT,
  });
  return (
    !!payment &&
    paymentReturnsSession(
      { ...payment, id: args.paymentId },
      new Set(carriers.map((o) => o.id)),
      args.exceptKey,
      args.drivesMarker,
    )
  );
}

/**
 * Whether the payment's owed marker or live refunds return a session that any of `carried` ran or missed; pure.
 * `exceptKey` leaves out the refund and the marker under that key itself; for that marker's own drive, also what
 * hand refunds settled of it, which its stored amount is already net of. Any other door counts them.
 */
export function paymentReturnsSession(
  payment: {
    id: string;
    refundOwedKey: string | null;
    refunds: readonly SessionRefund[];
  },
  carried: ReadonlySet<string>,
  exceptKey?: string,
  drivesMarker = false,
): boolean {
  const base = (key: string) => key.split(":restored:")[0];
  const own = (key: string | null) =>
    !!exceptKey && !!key && base(key) === base(exceptKey);
  const names = (key: string) => {
    const occurrenceId = sessionKeyOccurrence(key, payment.id);
    return occurrenceId !== null && carried.has(occurrenceId);
  };
  if (
    payment.refundOwedKey &&
    !own(payment.refundOwedKey) &&
    names(payment.refundOwedKey)
  ) {
    return true;
  }
  const markerHeld = drivesMarker && own(payment.refundOwedKey);
  const paidFor = (key: string) => names(key) && !(markerHeld && own(key));
  return payment.refunds.some(
    (r) => !own(r.dedupeKey) && refundPaidForPaise(r, payment.id, paidFor) > 0,
  );
}

const FAILED_ITEM = z.object({ unitPaise: z.number().int().positive() });

/** The largest refund under `key` on this payment that failed at the bank after its door was answered, as its person item records it; else null. */
export async function failedSessionRefundPaise(
  db: PrismaLike,
  args: { paymentId: string; key: string },
): Promise<number | null> {
  const items = await db.systemEvent.findMany({
    where: {
      correlationId: { startsWith: SESSION_REFUND_FAILED_PREFIX },
      AND: [
        { context: { path: ["paymentId"], equals: args.paymentId } },
        { context: { path: ["dedupeKey"], equals: keyBase(args.key) } },
      ],
    },
    select: { context: true },
  });
  const paise = items.flatMap((i) => {
    const item = FAILED_ITEM.safeParse(i.context);
    return item.success ? [item.data.unitPaise] : [];
  });
  return paise.length > 0 ? Math.max(...paise) : null;
}

/**
 * A seat that left settled every session it still held, so a session's own key is not sent on it afterwards; only
 * the drive of the owed marker under that key, which the leave counted, still runs, and a person's retry of a
 * refund under it that failed at the bank after the leave counted it, up to that refund's amount.
 */
async function seatLeftBeforeSessionKey(
  db: PrismaLike,
  args: {
    appointmentId: string;
    paymentId: string;
    key: string;
    amountPaise?: number;
  },
): Promise<boolean> {
  const payment = await db.payment.findUnique({
    where: { id: args.paymentId },
    select: { userId: true, refundOwedKey: true },
  });
  if (!payment) return false;
  const live = await db.appointmentParticipant.findFirst({
    where: {
      appointmentId: args.appointmentId,
      status: { in: LIVE_PARTICIPANT_STATUSES },
      OR: [
        { paymentId: args.paymentId },
        { paymentId: null, userId: payment.userId },
      ],
    },
    select: { id: true },
  });
  if (live) return false;
  if (
    payment.refundOwedKey &&
    keyBase(payment.refundOwedKey) === keyBase(args.key)
  ) {
    return false;
  }
  if (args.amountPaise === undefined) return true;
  const failed = await failedSessionRefundPaise(db, args);
  return failed === null || args.amountPaise > failed;
}

/** The refusal a door gets for a class session its payment already got back or owes under another key. */
export const SESSION_ALREADY_REFUNDED_MESSAGE =
  "This session can no longer be refunded.";

/**
 * Whether a refund or owed marker under `key` would return a class session this payment already got back, or owes,
 * under another key, or that its seat settled when it left. Asked inside the transaction that reserves or stamps it,
 * so racing doors cannot both pass.
 */
export async function sessionKeyAlreadyReturned(
  db: PrismaLike,
  args: {
    paymentId: string;
    key: string;
    amountPaise?: number;
    drivesMarker?: boolean;
  },
): Promise<boolean> {
  const occurrenceId = sessionKeyOccurrence(args.key, args.paymentId);
  if (!occurrenceId) return false;
  const occurrence = await db.appointmentOccurrence.findUnique({
    where: { id: occurrenceId },
    select: {
      appointmentId: true,
      ordinal: true,
      appointment: { select: { classId: true } },
    },
  });
  if (!occurrence?.appointment.classId) return false;
  if (
    SESSION_KEY.test(keyBase(args.key)) &&
    (await seatLeftBeforeSessionKey(db, {
      ...args,
      appointmentId: occurrence.appointmentId,
    }))
  ) {
    return true;
  }
  return sessionNumberRefunded(db, {
    appointmentId: occurrence.appointmentId,
    paymentId: args.paymentId,
    ordinal: occurrence.ordinal,
    exceptKey: args.key,
    drivesMarker: args.drivesMarker,
  });
}
