/** The seller's one reply to a review of their product: PUT writes or replaces it, DELETE clears it. */
import { NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { applyRateLimit, reviewWriteLimiter } from "@/lib/rate-limit";
import {
  parseBody,
  requireProductManager,
} from "@/lib/digital-products/creator";
import {
  clearReviewReply,
  replyToReview,
  sellerReviewRefusal,
} from "@/lib/digital-products/reviews";
import { purgeDigitalProductSurfaces } from "@/lib/data/public-cache";
import { flushNotificationsAfter } from "@/lib/novu/stage-then-attempt";
import { productReviewReplySchema } from "@/schemas/digital-product-reviews";

type RouteParams = { params: Promise<{ productId: string; reviewId: string }> };

export async function PUT(request: Request, { params }: RouteParams) {
  const { productId, reviewId } = await params;
  const owned = await requireProductManager(productId);
  if (!owned.ok) return owned.error;
  const limited = await applyRateLimit(
    reviewWriteLimiter,
    `dp-review-reply:${owned.userId}`,
  );
  if (limited) return limited;
  const body = await parseBody(request, productReviewReplySchema);
  if (!body.ok) return body.error;

  const { result, bell } = await replyToReview({
    productId,
    reviewId,
    body: body.data.body,
  });
  const refused = sellerReviewRefusal(result);
  if (refused) return refused;
  if (bell) {
    await flushNotificationsAfter(
      { bells: [bell] },
      "digitalProduct.reviewReplied",
    );
  }
  purgeDigitalProductSurfaces(owned.product);
  return NextResponse.json({ data: { id: reviewId, replied: true } });
}

export async function DELETE(_request: Request, { params }: RouteParams) {
  const { productId, reviewId } = await params;
  const owned = await requireProductManager(productId);
  if (!owned.ok) return owned.error;
  const limited = await applyRateLimit(
    reviewWriteLimiter,
    `dp-review-reply:${owned.userId}`,
  );
  if (limited) return limited;

  const refused = sellerReviewRefusal(
    await clearReviewReply(prisma, { productId, reviewId }),
  );
  if (refused) return refused;
  purgeDigitalProductSurfaces(owned.product);
  return NextResponse.json({ data: { id: reviewId, replied: false } });
}
