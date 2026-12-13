import type { PrismaLike } from "@/lib/prisma";
import { incidentSessionOf, refundPaidForPaise } from "./class-series";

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
  const carried = new Set(carriers.map((o) => o.id));
  const names = (key: string) => {
    if (key.split(":restored:")[0] === args.exceptKey) return false;
    const occurrenceId = sessionKeyOccurrence(key, args.paymentId);
    return occurrenceId !== null && carried.has(occurrenceId);
  };
  const payment = await db.payment.findUnique({
    where: { id: args.paymentId },
    select: {
      refundOwedKey: true,
      refunds: {
        where: { status: { notIn: ["FAILED", "CANCELLED"] } },
        select: { dedupeKey: true, amountPaise: true, metadata: true },
      },
    },
  });
  if (!payment) return false;
  if (payment.refundOwedKey && names(payment.refundOwedKey)) return true;
  return payment.refunds.some(
    (r) => refundPaidForPaise(r, args.paymentId, names) > 0,
  );
}
