/**
 * The keys and the refund record of held top-ups, with no server import, so
 * the class ledger and any client-side reader can parse them.
 */
import { refundMetadataSchema } from "@/schemas/refund-metadata";

/**
 * A held top-up: the correlation id of the event a refund door records when
 * another door's owed refund held its own, and the source of the OPERATOR hold
 * it places (`owed-already-held:<payment>:<door key>`).
 */
export const OWED_ALREADY_HELD_PREFIX = "owed-already-held:";

/** The standing ops finding for a payment whose stuck marker blocks a cancel. */
export const REFUND_NEEDS_SUPPORT_PREFIX = "refund-needs-support:";

/** A hand refund's metadata as recorded: the owed refund it settled first, the held top-ups it paid, and its part of a class session. */
export const handRefundPaidSchema = refundMetadataSchema.pick({
  settledOwed: true,
  paysTopUps: true,
  paysSession: true,
});

/** How much of a hand refund its record accounts for, whatever it paid. */
export function handRecordedPaise(metadata: unknown): number {
  const hand = handRefundPaidSchema.safeParse(metadata);
  if (!hand.success) return 0;
  const { settledOwed, paysTopUps = [], paysSession } = hand.data;
  return (
    (settledOwed?.settledPaise ?? 0) +
    paysTopUps.reduce((sum, t) => sum + t.paise, 0) +
    (paysSession?.paise ?? 0)
  );
}

/** The door key a top-up was held for: the key of the refund that lost the owed marker. */
export const topUpDoorKey = (ref: string, paymentId: string): string | null => {
  const prefix = `${OWED_ALREADY_HELD_PREFIX}${paymentId}:`;
  return ref.startsWith(prefix) ? ref.slice(prefix.length) : null;
};
