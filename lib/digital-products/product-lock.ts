import type { Tx } from "@/lib/prisma";
import { sellingOwnerWhere } from "@/lib/digital-products/seller";

/** Serialises every file-set change of one product: reservations, verifications and removals. */
export async function lockDigitalProductRow(
  tx: Tx,
  productId: string,
): Promise<void> {
  await tx.$executeRaw`SELECT 1 FROM "DigitalProduct" WHERE id = ${productId} FOR UPDATE`;
}

export type DeliverableCheck = "DELIVERABLE" | "NO_DELIVERABLE" | "NOT_SELLING";

/**
 * Locks the product row, then answers whether a buyer could get it now: not
 * taken down with a VERIFIED file, and an owner who may sell (`sellingOwnerWhere`).
 */
export async function lockDeliverableDigitalProduct(
  tx: Tx,
  productId: string,
): Promise<DeliverableCheck> {
  await lockDigitalProductRow(tx, productId);
  const deliverable = await tx.digitalProduct.findFirst({
    where: {
      id: productId,
      takenDownAt: null,
      assets: { some: { status: "VERIFIED" } },
    },
    select: { id: true },
  });
  if (!deliverable) return "NO_DELIVERABLE";
  const selling = await tx.digitalProduct.findFirst({
    where: { id: productId, ...sellingOwnerWhere() },
    select: { id: true },
  });
  return selling ? "DELIVERABLE" : "NOT_SELLING";
}
