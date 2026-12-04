/**
 * Whether every refund on a payment says what it paid for: its key names the
 * obligation, or its record (`settledOwed` and `paysTopUps`) accounts for all of it.
 */
import { RefundStatus } from "@prisma/client";

import type { Tx } from "@/lib/prisma";
import {
  CLASS_END_REFUND_KEY_PREFIX,
  DISPUTE_LOST_KEY_PREFIX,
} from "@/lib/booking/class-series";
import { INCIDENT_REFUND_KEY_PREFIX } from "@/lib/booking/incident-keys";
import { handRefundPaidSchema } from "./top-up-record";

/** Ops items for a released seat whose refund waits for a person, keyed `<prefix><payment>`. */
export const SEAT_SHARE_UNRECORDED_PREFIX = "seat-share-unrecorded:";

/** Ops items for a class-end refund left to a person for the same reason, keyed `<prefix><classId>:pay:<payment>`: class end releases no seat. */
export const CLASS_END_UNRECORDED_PREFIX = "class-end-unrecorded:";

/** Refund keys that name the obligation they pay; a plain operator refund (`ops:`, `admin-refund:`) and a gateway refund (no key) name none. */
export const KNOWN_OBLIGATION_KEY_PREFIXES = [
  // One session, or the seat, of this payment.
  "occ:",
  "seat-leave:",
  "seat-exit:",
  CLASS_END_REFUND_KEY_PREFIX,
  DISPUTE_LOST_KEY_PREFIX,
  INCIDENT_REFUND_KEY_PREFIX,
  // A door that released the seat or cancelled the booking.
  "moderation:",
  "conduct-removal:",
  "cancel:",
  "event-cancel:",
  "admin-event-refund:",
  // A support remedy: separate money by rule.
  "case-recommendation:",
  // The capture, expiry and no-show doors, each priced by its own rule.
  "capture-unseated:",
  "late-capture:",
  "orphan-auto:",
  "pending-consultation:",
  "pending-subscription:",
  "approved-unallocated:",
  "parked-consultation:",
  "trial-cancel:",
  "expert-absent:",
  "consultant-no-show:",
  // An operator's return of session credits.
  "ops:credits:",
] as const;

/** Whether a refund key names a known obligation, its `:restored:` form included. */
export function namesKnownObligation(dedupeKey: string | null): boolean {
  if (!dedupeKey) return false;
  const key = dedupeKey.split(":restored:")[0];
  return KNOWN_OBLIGATION_KEY_PREFIXES.some((prefix) => key.startsWith(prefix));
}

export type PaymentRefund = {
  dedupeKey: string | null;
  amountPaise: number | bigint;
  metadata: unknown;
};

/** Whether a refund's whole amount is accounted for: by its key, or by what its record says it settled and paid. */
export function purposeRecorded(refund: PaymentRefund): boolean {
  if (namesKnownObligation(refund.dedupeKey)) return true;
  const meta = handRefundPaidSchema.safeParse(refund.metadata);
  const recorded = meta.success
    ? (meta.data.settledOwed?.settledPaise ?? 0) +
      (meta.data.paysTopUps ?? []).reduce((sum, t) => sum + t.paise, 0)
    : 0;
  return recorded >= Number(refund.amountPaise);
}

/** The payment's refunds that moved or are moving money, oldest first, read on `tx`. */
export function liveRefundsOf(tx: Pick<Tx, "refund">, paymentId: string) {
  return tx.refund.findMany({
    where: {
      paymentId,
      status: { in: [RefundStatus.SUCCEEDED, RefundStatus.PENDING] },
    },
    orderBy: { createdAt: "asc" },
    select: { dedupeKey: true, amountPaise: true, metadata: true },
  });
}
