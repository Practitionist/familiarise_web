/** PUT /api/digital-products/[productId]/assets/[assetId]/section — put a file in a section of its product, or in none. */
import { NextResponse } from "next/server";
import { moveAssetSectionSchema } from "@/schemas/digital-products";
import {
  jsonError,
  parseBody,
  requireProductManager,
} from "@/lib/digital-products/creator";
import { writeProductSections } from "@/lib/digital-products/section-writes";

type RouteParams = { params: Promise<{ productId: string; assetId: string }> };

/** The versions a move carries: the file's current one and any replacement in flight. */
const LIVE_STATUSES = ["PENDING", "VERIFIED"] as const;

export async function PUT(request: Request, { params }: RouteParams) {
  const { productId, assetId } = await params;
  const owned = await requireProductManager(productId);
  if (!owned.ok) return owned.error;
  const body = await parseBody(request, moveAssetSectionSchema);
  if (!body.ok) return body.error;
  const { sectionId } = body.data;

  const moved = await writeProductSections(owned.product, async (tx) => {
    const file = await tx.digitalProductAsset.findFirst({
      where: { id: assetId, productId, status: { in: [...LIVE_STATUSES] } },
      select: { lineageId: true },
    });
    if (!file) return { changed: false, result: false };
    // The section is proven to be this product's in the statement that writes it.
    const { count } = await tx.digitalProductAsset.updateMany({
      where: {
        productId,
        lineageId: file.lineageId,
        status: { in: [...LIVE_STATUSES] },
        ...(sectionId
          ? { product: { sections: { some: { id: sectionId } } } }
          : {}),
      },
      data: { sectionId },
    });
    return { changed: count > 0, result: count > 0 };
  });
  if (!moved) return jsonError(404, "NOT_FOUND", "File or section not found");
  return NextResponse.json({ data: { assetId, sectionId } });
}
