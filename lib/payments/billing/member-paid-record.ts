/** What a ₹0 refund row of a booking its member paid whole records in place of its amount. The refund readers load this first, so it imports none of them. */
import { refundMetadataSchema } from "@/schemas/refund-metadata";

const priceRecorded = refundMetadataSchema.pick({ memberPaid: true });
/** What such a row records; undefined on every other refund. */
export const recordedOn = (metadata: unknown) => {
  const parsed = priceRecorded.safeParse(metadata);
  return parsed.success ? parsed.data.memberPaid : undefined;
};

/** How much of the price one of its ₹0 refund rows gave back. */
export const pricedPaise = (metadata: unknown): number =>
  recordedOn(metadata)?.pricePaise ?? 0;
/** The amount a refund was asked for: the row's own, or on a booking its member paid whole what it records. */
export const askedRefundPaise = (refund: {
  amountPaise: number | bigint;
  metadata?: unknown;
}): number => {
  const record = recordedOn(refund.metadata);
  return record?.askedPaise ?? record?.pricePaise ?? Number(refund.amountPaise);
};

/** What a refund row gave back: its amount, or its recorded part of the price on a booking its member paid whole. */
export const refundPricePaise = (refund: {
  amountPaise: number | bigint;
  metadata: unknown;
}): number => pricedPaise(refund.metadata) || Number(refund.amountPaise);

/** Goodwill owed on a payment and not sent yet: a member's own, or money a close owed that a refused goodwill refund stood in for. */
export const GOODWILL_OWED_KEY_PREFIX = "goodwill-owed:";

export const isGoodwillOwedKey = (owedKey: string): boolean =>
  owedKey.startsWith(GOODWILL_OWED_KEY_PREFIX);

/** The refund a member's own payment owes for the share of a booking given back. */
export const CREDIT_BACK_PREFIX = "overage-credit-back:";
