import type { z } from "zod";
import type { Tx } from "@/lib/prisma";
import type { updateDigitalProductSchema } from "@/schemas/digital-products";

export type ListingEdit = z.infer<typeof updateDigitalProductSchema>;

/** In the publish transaction, after its status CAS matched: the price from the publication instant. */
export async function recordPublicationPriceTx(
  tx: Tx,
  productId: string,
  publishedAt: Date,
): Promise<void> {
  const { pricePaise } = await tx.digitalProduct.findUniqueOrThrow({
    where: { id: productId },
    select: { pricePaise: true },
  });
  await tx.digitalProductPriceChange.createMany({
    data: [{ productId, pricePaise, effectiveFrom: publishedAt }],
  });
}

/**
 * The owner's listing edit. One that sets a price is written only while the
 * product still has the status, price and publication it read, so two edits
 * never both record against one earlier price; a PUBLISHED product's new price
 * is recorded here. A publication with no row yet gets the pre-edit price as a
 * baseline first seen 1 ms before the edit: nothing vouches for it earlier.
 * Answers false when another write moved the product first.
 */
export async function writeListingEditTx(
  tx: Tx,
  productId: string,
  edit: ListingEdit,
  now: Date,
): Promise<boolean> {
  const before = await tx.digitalProduct.findUniqueOrThrow({
    where: { id: productId },
    select: { status: true, pricePaise: true, publishedAt: true },
  });
  const newPrice = edit.pricePaise;
  const written = await tx.digitalProduct.updateMany({
    where:
      newPrice === undefined ? { id: productId } : { id: productId, ...before },
    data: edit,
  });
  if (written.count === 0) return false;
  const { publishedAt } = before;
  if (
    newPrice === undefined ||
    newPrice === before.pricePaise ||
    before.status !== "PUBLISHED" ||
    !publishedAt
  ) {
    return true;
  }
  const recorded = await tx.digitalProductPriceChange.findFirst({
    where: { productId, effectiveFrom: { gte: publishedAt } },
    select: { id: true },
  });
  await tx.digitalProductPriceChange.createMany({
    data: [
      ...(recorded
        ? []
        : [
            {
              productId,
              pricePaise: before.pricePaise,
              effectiveFrom: new Date(now.getTime() - 1),
            },
          ]),
      { productId, pricePaise: newPrice, effectiveFrom: now },
    ],
  });
  return true;
}
