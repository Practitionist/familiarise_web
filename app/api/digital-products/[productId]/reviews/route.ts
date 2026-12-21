/** The product page's later review pages, for whoever may open the page; seller state only for its manager. */
import { NextResponse } from "next/server";
import type { Prisma } from "@prisma/client";
import prisma from "@/lib/prisma";
import { getOptionalSession } from "@/lib/auth-server";
import { digitalProductDiscoverableWhere } from "@/lib/api/plans/visibility";
import {
  isOrgCatalogManager,
  sellerOpensProductWhere,
} from "@/lib/digital-products/seller";
import { jsonError } from "@/lib/digital-products/creator";
import { malformedIdResponse } from "@/lib/api/parse";
import { readProductReviewsAfter } from "@/lib/data/digital-product-reviews";
import { reviewCursorSchema } from "@/lib/data/review-cursor";

type RouteParams = { params: Promise<{ productId: string }> };

export async function GET(request: Request, { params }: RouteParams) {
  const { productId } = await params;
  const malformed = malformedIdResponse(productId);
  if (malformed) return malformed;
  const cursor = new URL(request.url).searchParams.get("cursor") ?? "";
  if (!reviewCursorSchema.safeParse(cursor).success) {
    return jsonError(400, "INVALID_CURSOR", "Invalid cursor");
  }
  const user = (await getOptionalSession())?.user;
  // The product page's own rule: on sale, held off sale by this viewer, or theirs off sale.
  const opens: Prisma.DigitalProductWhereInput[] = [
    digitalProductDiscoverableWhere(),
  ];
  if (user?.id) {
    opens.push({
      status: { in: ["PUBLISHED", "ARCHIVED"] },
      takenDownAt: null,
      purchases: { some: { buyerId: user.id, status: "SUCCEEDED" } },
    });
    opens.push(sellerOpensProductWhere(user.id));
  }
  const product = await prisma.digitalProduct.findFirst({
    where: { id: productId, OR: opens },
    select: { expertProfileId: true, organizationId: true },
  });
  if (!product) return jsonError(404, "NOT_FOUND", "Product not found");

  const page = await readProductReviewsAfter(productId, cursor);
  const manages = !user?.id
    ? false
    : product.expertProfileId
      ? user.expertProfileId === product.expertProfileId
      : product.organizationId
        ? await isOrgCatalogManager(prisma, user.id, product.organizationId)
        : false;
  return NextResponse.json({
    data: {
      reviews: page.reviews.map(({ seller, ...review }) =>
        manages ? { ...review, seller } : review,
      ),
      nextCursor: page.nextCursor,
    },
  });
}
