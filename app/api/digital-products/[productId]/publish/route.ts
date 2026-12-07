/** POST /api/digital-products/[productId]/publish — DRAFT or ARCHIVED to PUBLISHED, by CAS. */
import { NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import {
  jsonError,
  requireProductManager,
} from "@/lib/digital-products/creator";
import { lockDigitalProductRow } from "@/lib/digital-products/product-lock";
import { recordPublicationPriceTx } from "@/lib/digital-products/price-history";
import { purgeDigitalProductSurfaces } from "@/lib/data/public-cache";
import { isHostOrgsEnabled } from "@/lib/enterprise/feature-flag";

type RouteParams = { params: Promise<{ productId: string }> };

export async function POST(_request: Request, { params }: RouteParams) {
  const { productId } = await params;
  const owned = await requireProductManager(productId);
  if (!owned.ok) return owned.error;
  if (owned.product.takenDownAt) {
    return jsonError(409, "TAKEN_DOWN", "This product was taken down");
  }
  // An organisation sells only while hosting organisations are enabled.
  if (owned.product.organizationId && !isHostOrgsEnabled()) {
    return jsonError(
      409,
      "HOST_ORGS_DISABLED",
      "Organisations cannot sell products right now",
    );
  }

  // Under the file-set lock, so a file removal cannot empty the product mid-publish.
  const published = await prisma.$transaction(async (tx) => {
    await lockDigitalProductRow(tx, productId);
    const publishedAt = new Date();
    const flipped = await tx.digitalProduct.updateMany({
      where: {
        id: productId,
        status: { in: ["DRAFT", "ARCHIVED"] },
        takenDownAt: null,
        assets: { some: { status: "VERIFIED" } },
      },
      data: { status: "PUBLISHED", publishedAt, archivedAt: null },
    });
    if (flipped.count === 1) {
      await recordPublicationPriceTx(tx, productId, publishedAt);
    }
    return flipped;
  });
  if (published.count === 0) {
    return owned.product.status === "PUBLISHED"
      ? jsonError(409, "ALREADY_PUBLISHED", "This product is already live")
      : jsonError(
          409,
          "NO_VERIFIED_FILE",
          "Upload at least one file that passes verification first",
        );
  }
  purgeDigitalProductSurfaces(owned.product);
  return NextResponse.json({ data: { id: productId, status: "PUBLISHED" } });
}
