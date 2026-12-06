/** The caller's own review of a product: GET reads it, PUT creates or edits it, DELETE removes it. */
import { NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { requireApiAuth } from "@/lib/auth-helpers";
import { applyRateLimit, reviewWriteLimiter } from "@/lib/rate-limit";
import { jsonError, parseBody } from "@/lib/digital-products/creator";
import {
  deleteOwnReview,
  purgeReviewedProductSurfaces,
  readOwnReviewState,
  writeOwnReview,
} from "@/lib/digital-products/reviews";
import { flushNotificationsAfter } from "@/lib/novu/stage-then-attempt";
import { productReviewSchema } from "@/schemas/digital-product-reviews";

type RouteParams = { params: Promise<{ productId: string }> };

/** One answer for every missing proof: no purchase, unpaid, refunded, unopened or someone else's. */
const NOT_ALLOWED =
  "Only buyers who have played or downloaded this product can review it.";
const REMOVED = "Our team removed your review, so it can't be changed.";

export async function GET(_request: Request, { params }: RouteParams) {
  const auth = await requireApiAuth();
  if (auth.error) return auth.error;
  const { productId } = await params;
  const state = await readOwnReviewState(
    prisma,
    productId,
    auth.session.user.id,
  );
  return NextResponse.json({ data: state });
}

export async function PUT(request: Request, { params }: RouteParams) {
  const auth = await requireApiAuth();
  if (auth.error) return auth.error;
  const buyerId = auth.session.user.id;
  const limited = await applyRateLimit(
    reviewWriteLimiter,
    `dp-review:${buyerId}`,
  );
  if (limited) return limited;
  const body = await parseBody(request, productReviewSchema);
  if (!body.ok) return body.error;

  const { productId } = await params;
  const written = await writeOwnReview({ productId, buyerId, ...body.data });
  if (written.outcome === "not_eligible") {
    return jsonError(403, "REVIEW_NOT_ALLOWED", NOT_ALLOWED);
  }
  if (written.outcome === "removed") {
    return jsonError(409, "REVIEW_REMOVED", REMOVED);
  }
  if (written.outcome === "created" && written.bell) {
    await flushNotificationsAfter(
      { bells: [written.bell] },
      "digitalProduct.reviewReceived",
    );
  }
  // An unchanged save purges too, so retrying a write whose purge failed after the commit repairs the cache.
  await purgeReviewedProductSurfaces(productId);
  return NextResponse.json(
    { data: { id: written.reviewId, outcome: written.outcome } },
    { status: written.outcome === "created" ? 201 : 200 },
  );
}

export async function DELETE(_request: Request, { params }: RouteParams) {
  const auth = await requireApiAuth();
  if (auth.error) return auth.error;
  const buyerId = auth.session.user.id;
  const limited = await applyRateLimit(
    reviewWriteLimiter,
    `dp-review:${buyerId}`,
  );
  if (limited) return limited;

  const { productId } = await params;
  const deleted = await deleteOwnReview(prisma, productId, buyerId);
  if (deleted === "removed") {
    return jsonError(409, "REVIEW_REMOVED", REMOVED);
  }
  if (deleted === "none") {
    return jsonError(404, "NOT_FOUND", "You have no review of this product");
  }
  await purgeReviewedProductSurfaces(productId);
  return NextResponse.json({ data: { deleted: true } });
}
