/**
 * The keys and the refund record of held top-ups, with no server import, so
 * the class ledger and any client-side reader can parse them.
 */
import { z } from "zod";

/**
 * A held top-up: the correlation id of the event a refund door records when
 * another door's owed refund held its own, and the source of the OPERATOR hold
 * it places (`owed-already-held:<payment>:<door key>`).
 */
export const OWED_ALREADY_HELD_PREFIX = "owed-already-held:";

const paidTopUpSchema = z.object({
  ref: z.string().min(1),
  paise: z.number().int().positive(),
});
export type PaidTopUp = z.infer<typeof paidTopUpSchema>;

/** A hand refund's metadata as recorded: the owed refund it settled first, and the held top-ups it paid. */
export const handRefundPaidSchema = z.object({
  settledOwed: z
    .object({ key: z.string(), settledPaise: z.number() })
    .optional(),
  paysTopUps: z.array(paidTopUpSchema).optional(),
});

/** The door key a top-up was held for: the key of the refund that lost the owed marker. */
export const topUpDoorKey = (ref: string, paymentId: string): string | null => {
  const prefix = `${OWED_ALREADY_HELD_PREFIX}${paymentId}:`;
  return ref.startsWith(prefix) ? ref.slice(prefix.length) : null;
};
