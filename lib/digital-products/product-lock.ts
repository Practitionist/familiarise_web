import type { Tx } from "@/lib/prisma";
import { isHostOrgsEnabled } from "@/lib/enterprise/feature-flag";
import { SELLING_ORGANIZATION_WHERE } from "@/lib/digital-products/seller";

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
 * An organisation seller's row is then held by `holdSellingOrganizationTx`.
 */
export async function lockDeliverableDigitalProduct(
  tx: Tx,
  productId: string,
): Promise<DeliverableCheck> {
  await lockDigitalProductRow(tx, productId);
  const product = await tx.digitalProduct.findFirst({
    where: {
      id: productId,
      takenDownAt: null,
      assets: { some: { status: "VERIFIED" } },
    },
    select: { consultantProfileId: true, organizationId: true },
  });
  if (!product) return "NO_DELIVERABLE";
  if (product.consultantProfileId) return "DELIVERABLE";
  if (!product.organizationId || !isHostOrgsEnabled()) return "NOT_SELLING";
  return (await holdSellingOrganizationTx(tx, product.organizationId))
    ? "DELIVERABLE"
    : "NOT_SELLING";
}

/**
 * A same-value write that matches only an organisation that may still sell; it
 * holds the row to commit, so a deactivation lands wholly before or after the sale.
 * Lock order: the product row first, then this one.
 */
async function holdSellingOrganizationTx(
  tx: Tx,
  organizationId: string,
): Promise<boolean> {
  const { count } = await tx.organization.updateMany({
    where: { id: organizationId, ...SELLING_ORGANIZATION_WHERE },
    data: { canHost: true },
  });
  return count === 1;
}
