/**
 * PATCH  /api/digital-products/[productId]/sections/[sectionId] — rename a section.
 * DELETE /api/digital-products/[productId]/sections/[sectionId] — delete it; its files stay in the product, in no section.
 */
import { NextResponse } from "next/server";
import { productSectionTitleSchema } from "@/schemas/digital-products";
import {
  jsonError,
  parseBody,
  requireProductManager,
} from "@/lib/digital-products/creator";
import { writeProductSections } from "@/lib/digital-products/section-writes";

type RouteParams = {
  params: Promise<{ productId: string; sectionId: string }>;
};

const notFound = () => jsonError(404, "NOT_FOUND", "Section not found");

export async function PATCH(request: Request, { params }: RouteParams) {
  const { productId, sectionId } = await params;
  const owned = await requireProductManager(productId);
  if (!owned.ok) return owned.error;
  const body = await parseBody(request, productSectionTitleSchema);
  if (!body.ok) return body.error;

  const renamed = await writeProductSections(owned.product, async (tx) => {
    const { count } = await tx.digitalProductSection.updateMany({
      where: { id: sectionId, productId },
      data: { title: body.data.title },
    });
    return { changed: count > 0, result: count > 0 };
  });
  if (!renamed) return notFound();
  return NextResponse.json({ data: { id: sectionId, title: body.data.title } });
}

export async function DELETE(_request: Request, { params }: RouteParams) {
  const { productId, sectionId } = await params;
  const owned = await requireProductManager(productId);
  if (!owned.ok) return owned.error;

  // The foreign key sets each file's sectionId to null.
  const deleted = await writeProductSections(owned.product, async (tx) => {
    const { count } = await tx.digitalProductSection.deleteMany({
      where: { id: sectionId, productId },
    });
    return { changed: count > 0, result: count > 0 };
  });
  if (!deleted) return notFound();
  return NextResponse.json({ data: { id: sectionId, deleted: true } });
}
