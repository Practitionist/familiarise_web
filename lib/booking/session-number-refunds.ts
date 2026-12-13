import type { Prisma } from "@prisma/client";
import type { PrismaLike } from "@/lib/prisma";
import {
  incidentSessionOf,
  refundPaidForPaise,
  type SessionRefund,
} from "./class-series";

const SESSION_KEY = /^occ:([^:]+):pay:([^:]+)$/;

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
    )
  );
}

/** Whether the payment's owed marker or live refunds return a session that any of `carried` ran or missed; pure. */
export function paymentReturnsSession(
  payment: {
    id: string;
    refundOwedKey: string | null;
    refunds: readonly SessionRefund[];
  },
  carried: ReadonlySet<string>,
  exceptKey?: string,
): boolean {
  const names = (key: string) => {
    if (key.split(":restored:")[0] === exceptKey) return false;
    const occurrenceId = sessionKeyOccurrence(key, payment.id);
    return occurrenceId !== null && carried.has(occurrenceId);
  };
  if (payment.refundOwedKey && names(payment.refundOwedKey)) return true;
  return payment.refunds.some(
    (r) => refundPaidForPaise(r, payment.id, names) > 0,
  );
}
