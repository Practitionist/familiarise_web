/** POST /api/digital-products/[productId]/sections/reorder — set section order from the full id list. */
import { NextResponse } from "next/server";
import { reorderProductSectionsSchema } from "@/schemas/digital-products";
import {
  jsonError,
  parseBody,
  requireProductManager,
} from "@/lib/digital-products/creator";
import { writeProductSections } from "@/lib/digital-products/section-writes";

type RouteParams = { params: Promise<{ productId: string }> };

export async function POST(request: Request, { params }: RouteParams) {
  const { productId } = await params;
  const owned = await requireProductManager(productId);
  if (!owned.ok) return owned.error;
  const body = await parseBody(request, reorderProductSectionsSchema);
  if (!body.ok) return body.error;
  const { sectionIds } = body.data;

  // The list must be exactly the product's sections, read under the lock.
  const reordered = await writeProductSections(owned.product, async (tx) => {
    const own = await tx.digitalProductSection.findMany({
      where: { productId },
      select: { id: true },
    });
    const ownIds = new Set(own.map((s) => s.id));
    if (
      own.length !== sectionIds.length ||
      !sectionIds.every((id) => ownIds.has(id))
    ) {
      return { changed: false, result: false };
    }
    for (const [order, id] of sectionIds.entries()) {
      await tx.digitalProductSection.updateMany({
        where: { id, productId },
        data: { order },
      });
    }
    return { changed: true, result: true };
  });
  if (!reordered) {
    return jsonError(
      400,
      "SECTIONS_MISMATCH",
      "List every section of this product exactly once",
    );
  }
  return NextResponse.json({ data: { sectionIds } });
}
