/** POST /api/digital-products/[productId]/sections — add a section after the last one. */
import { NextResponse } from "next/server";
import { productSectionTitleSchema } from "@/schemas/digital-products";
import {
  jsonError,
  parseBody,
  requireProductManager,
} from "@/lib/digital-products/creator";
import {
  PRODUCT_SECTION_SELECT,
  writeProductSections,
} from "@/lib/digital-products/section-writes";
import { DIGITAL_PRODUCT_MAX_SECTIONS } from "@/lib/digital-products/constants";

type RouteParams = { params: Promise<{ productId: string }> };

export async function POST(request: Request, { params }: RouteParams) {
  const { productId } = await params;
  const owned = await requireProductManager(productId);
  if (!owned.ok) return owned.error;
  const body = await parseBody(request, productSectionTitleSchema);
  if (!body.ok) return body.error;

  // Counted under the lock, so two adds cannot both take the last slot.
  const created = await writeProductSections(owned.product, async (tx) => {
    const existing = await tx.digitalProductSection.aggregate({
      where: { productId },
      _count: { _all: true },
      _max: { order: true },
    });
    if (existing._count._all >= DIGITAL_PRODUCT_MAX_SECTIONS) {
      return { changed: false, result: null };
    }
    const section = await tx.digitalProductSection.create({
      data: {
        productId,
        title: body.data.title,
        order: (existing._max.order ?? -1) + 1,
      },
      select: PRODUCT_SECTION_SELECT,
    });
    return { changed: true, result: section };
  });
  if (!created) {
    return jsonError(
      409,
      "TOO_MANY_SECTIONS",
      `A product holds at most ${DIGITAL_PRODUCT_MAX_SECTIONS} sections`,
      { limit: DIGITAL_PRODUCT_MAX_SECTIONS },
    );
  }
  return NextResponse.json({ data: created }, { status: 201 });
}
