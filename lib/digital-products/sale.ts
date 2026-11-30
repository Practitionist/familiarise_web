import type { DigitalProductStatus, OrgPlanVisibility } from "@prisma/client";
import prisma, { type PrismaLike, type Tx } from "@/lib/prisma";
import {
  isOrgCatalogManager,
  organizationCanSell,
} from "@/lib/digital-products/seller";

export interface ProductForSale {
  id: string;
  consultantProfileId: string | null;
  organizationId: string | null;
  visibility: OrgPlanVisibility;
  status: DigitalProductStatus;
  takenDownAt: Date | null;
  pricePaise: number;
}

export type SaleRefusal =
  "NOT_FOUND" | "NOT_FOR_SALE" | "OWN_PRODUCT" | "ORG_MEMBERSHIP_REQUIRED";

export const SALE_REFUSAL_STATUS: Record<SaleRefusal, number> = {
  NOT_FOUND: 404,
  NOT_FOR_SALE: 409,
  OWN_PRODUCT: 400,
  ORG_MEMBERSHIP_REQUIRED: 403,
};

/** Whether this buyer may buy or claim the product right now, and on what price. */
export async function checkProductForSale(
  productId: string,
  buyer: { id: string; consultantProfileId?: string | null },
): Promise<
  { ok: true; product: ProductForSale } | { ok: false; code: SaleRefusal }
> {
  const row = await prisma.digitalProduct.findUnique({
    where: { id: productId },
    select: {
      id: true,
      consultantProfileId: true,
      organizationId: true,
      visibility: true,
      status: true,
      takenDownAt: true,
      pricePaise: true,
      organization: { select: { status: true, canHost: true } },
    },
  });
  if (!row) return { ok: false, code: "NOT_FOUND" };
  const { organization, ...product } = row;
  // An organisation's product is on sale only while the organisation may sell.
  const sellerCanSell = product.consultantProfileId
    ? true
    : product.organizationId !== null && organizationCanSell(organization);
  if (product.status !== "PUBLISHED" || product.takenDownAt || !sellerCanSell) {
    return { ok: false, code: "NOT_FOR_SALE" };
  }
  if (
    buyer.consultantProfileId &&
    buyer.consultantProfileId === product.consultantProfileId
  ) {
    return { ok: false, code: "OWN_PRODUCT" };
  }
  if (
    !product.consultantProfileId &&
    product.organizationId &&
    (await isOrgCatalogManager(prisma, buyer.id, product.organizationId))
  ) {
    return { ok: false, code: "OWN_PRODUCT" };
  }
  if (!(await meetsVisibility(prisma, buyer.id, product))) {
    return { ok: false, code: "ORG_MEMBERSHIP_REQUIRED" };
  }
  return { ok: true, product };
}

/** An ORG_ONLY product sells only to an ACTIVE member of its organisation. */
async function meetsVisibility(
  db: Pick<PrismaLike, "membership">,
  buyerId: string,
  product: { visibility: OrgPlanVisibility; organizationId: string | null },
): Promise<boolean> {
  if (product.visibility !== "ORG_ONLY") return true;
  if (!product.organizationId) return false;
  const member = await db.membership.findFirst({
    where: {
      userId: buyerId,
      organizationId: product.organizationId,
      status: "ACTIVE",
    },
    select: { id: true },
  });
  return member !== null;
}

export type FreeClaimRecheck =
  "OPEN" | "NOT_FOR_SALE" | "PRICE_CHANGED" | "ORG_MEMBERSHIP_REQUIRED";

/** Under the product lock: still PUBLISHED, still free, and an ORG_ONLY claimer still a member. */
export async function recheckFreeClaimTx(
  tx: Tx,
  productId: string,
  buyerId: string,
): Promise<FreeClaimRecheck> {
  const product = await tx.digitalProduct.findUnique({
    where: { id: productId },
    select: {
      status: true,
      pricePaise: true,
      visibility: true,
      organizationId: true,
    },
  });
  if (product?.status !== "PUBLISHED") return "NOT_FOR_SALE";
  if (product.pricePaise !== 0) return "PRICE_CHANGED";
  return (await meetsVisibility(tx, buyerId, product))
    ? "OPEN"
    : "ORG_MEMBERSHIP_REQUIRED";
}
