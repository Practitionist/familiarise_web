import * as Sentry from "@sentry/nextjs";
import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import prisma from "@/lib/prisma";
import {
  requireApiAuth,
  checkOwnership,
  forbiddenResponse,
} from "@/lib/auth-helpers";
import { recomputeConsultantRating } from "@/lib/reviews";
import {
  publicReviewSelect,
  sanitisePublicReview,
} from "@/lib/data/review-public";
import { purgeReviewSurfaces } from "@/lib/data/public-cache";
import { PUBLIC_REVIEW_WHERE } from "@/lib/reviews-plan";
import { withSerializableRetry } from "@/lib/db/serializable-retry";
import { applyRateLimit, reviewWriteLimiter } from "@/lib/rate-limit";
import { malformedIdResponse } from "@/lib/api/parse";

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const malformed = malformedIdResponse(id);
    if (malformed) return malformed;

    const review = await prisma.expertReview.findFirst({
      relationLoadStrategy: "join",
      where: { id, deletedAt: null, AND: [PUBLIC_REVIEW_WHERE] },
      select: publicReviewSelect,
    });

    if (!review) {
      return NextResponse.json({ error: "Review not found" }, { status: 404 });
    }

    return NextResponse.json(sanitisePublicReview(review), { status: 200 });
  } catch (error) {
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "auth" } },
    );
    console.error("Error getting review:", error);
    return NextResponse.json(
      { error: "Internal Server Error" },
      { status: 500 },
    );
  }
}

/** A review write: the caller is signed in and within the review write limit; `id` is the review in the route. */
async function openReviewWrite(params: Promise<{ id: string }>) {
  const authResult = await requireApiAuth();
  if (authResult.error)
    return { ok: false as const, response: authResult.error };
  const { session } = authResult;

  const limited = await applyRateLimit(
    reviewWriteLimiter,
    `reviews:${session.user.id}`,
  );
  if (limited) return { ok: false as const, response: limited };

  return { ok: true as const, session, id: (await params).id };
}

export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const opened = await openReviewWrite(params);
    if (!opened.ok) return opened.response;
    const { session, id } = opened;

    const review = await prisma.expertReview.findUnique({
      where: { id: id },
      select: {
        learnerProfileId: true,
        expertProfileId: true,
        deletedAt: true,
        removedBy: true,
      },
    });

    if (!review) {
      return NextResponse.json({ error: "Review not found" }, { status: 404 });
    }

    if (!checkOwnership(session, review.learnerProfileId, "consultee")) {
      return forbiddenResponse("You can only delete your own reviews");
    }

    if (review.deletedAt) {
      if (review.removedBy === "AUTHOR") {
        return NextResponse.json(
          { message: "Review withdrawn" },
          { status: 200 },
        );
      }
      return NextResponse.json({ error: "Review not found" }, { status: 404 });
    }

    // Soft, never hard: the unique is not partial on `deletedAt`, so the withdrawn
    // row keeps its slot and `removedBy = AUTHOR` is what lets the author revive it.
    await withSerializableRetry(() =>
      prisma.$transaction(
        async (tx) => {
          const removed = await tx.expertReview.updateMany({
            // Idempotent and race-safe: the second of two concurrent deletes
            // writes nothing rather than overwriting the first one's timestamp
            // and its attribution.
            where: { id, deletedAt: null },
            data: { deletedAt: new Date(), removedBy: "AUTHOR" },
          });
          if (removed.count === 0) return;
          await recomputeConsultantRating(tx, review.expertProfileId);
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      ),
    );

    purgeReviewSurfaces(review.expertProfileId);

    return NextResponse.json(
      { message: "Review deleted successfully" },
      { status: 200 },
    );
  } catch (error) {
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "auth" } },
    );
    console.error("Error deleting review:", error);
    return NextResponse.json(
      { error: "Internal Server Error" },
      { status: 500 },
    );
  }
}
