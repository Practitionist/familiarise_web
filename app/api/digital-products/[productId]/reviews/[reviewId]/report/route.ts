/** POST — the seller reports a review of their product to our team, once. */
import { NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { applyRateLimit, spamLimiter } from "@/lib/rate-limit";
import {
  parseBody,
  requireProductManager,
} from "@/lib/digital-products/creator";
import {
  reportReview,
  sellerReviewRefusal,
} from "@/lib/digital-products/reviews";
import { purgeDigitalProductSurfaces } from "@/lib/data/public-cache";
import { productReviewReportSchema } from "@/schemas/digital-product-reviews";

type RouteParams = { params: Promise<{ productId: string; reviewId: string }> };

export async function POST(request: Request, { params }: RouteParams) {
  const { productId, reviewId } = await params;
  const owned = await requireProductManager(productId);
  if (!owned.ok) return owned.error;
  const limited = await applyRateLimit(
    spamLimiter,
    `dp-review-report:${owned.userId}`,
  );
  if (limited) return limited;
  const body = await parseBody(request, productReviewReportSchema);
  if (!body.ok) return body.error;

  const refused = sellerReviewRefusal(
    await reportReview(prisma, {
      productId,
      reviewId,
      reason: body.data.reason,
    }),
  );
  if (refused) return refused;
  purgeDigitalProductSurfaces(owned.product);
  return NextResponse.json({ data: { id: reviewId, reported: true } });
}
