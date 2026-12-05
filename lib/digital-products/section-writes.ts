import prisma, { type Tx } from "@/lib/prisma";
import { lockDigitalProductRow } from "@/lib/digital-products/product-lock";
import { purgeDigitalProductSurfaces } from "@/lib/data/public-cache";
import type { OwnedProduct } from "@/lib/digital-products/creator";

/** The columns a section route answers with. */
export const PRODUCT_SECTION_SELECT = {
  id: true,
  title: true,
  order: true,
} as const;

/**
 * Runs one section write in a transaction under the product row lock. A write
 * that changed a row of a published product purges its public pages after the commit.
 */
export async function writeProductSections<T>(
  product: OwnedProduct,
  write: (tx: Tx) => Promise<{ changed: boolean; result: T }>,
): Promise<T> {
  const outcome = await prisma.$transaction(async (tx) => {
    await lockDigitalProductRow(tx, product.id);
    const written = await write(tx);
    if (!written.changed) return { ...written, published: false };
    const current = await tx.digitalProduct.findUnique({
      where: { id: product.id },
      select: { status: true },
    });
    return { ...written, published: current?.status === "PUBLISHED" };
  });
  if (outcome.published) purgeDigitalProductSurfaces(product);
  return outcome.result;
}
