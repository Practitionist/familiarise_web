/** What a ₹0 refund row of a booking its member paid whole records in place of its amount. The refund readers load this first, so it imports none of them. */
import { refundMetadataSchema } from "@/schemas/refund-metadata";

const priceRecorded = refundMetadataSchema.pick({ memberPaid: true });
const recordedOn = (metadata: unknown) => {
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

/** The money a refund sent: the row's own, or on a booking its member paid whole what went back on their payment. */
export const sentRefundPaise = (refund: {
  amountPaise: number | bigint;
  metadata: unknown;
}): number =>
  recordedOn(refund.metadata)?.sentPaise ?? Number(refund.amountPaise);

/** What a refund row gave back: its amount, or its recorded part of the price on a booking its member paid whole. */
export const refundPricePaise = (refund: {
  amountPaise: number | bigint;
  metadata: unknown;
}): number => pricedPaise(refund.metadata) || Number(refund.amountPaise);
