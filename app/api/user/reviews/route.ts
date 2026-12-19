import { NextRequest, NextResponse } from "next/server";
import prisma, { type Tx } from "@/lib/prisma";
import {
  publicReviewSelect,
  sanitisePublicReview,
} from "@/lib/data/review-public";
import { Prisma } from "@prisma/client";
import { notifyNewReview } from "@/lib/novu";
import { flushNotificationsAfter } from "@/lib/novu/stage-then-attempt";
import { goHref } from "@/lib/dashboard/go";
import { stageNewReviewEmail } from "@/lib/email/senders/people";
import { CreateReviewSchema } from "@/schemas/feedbacks";
import { apiError } from "@/lib/errors";
import { getSession } from "@/lib/auth-server";
import { purgeReviewSurfaces } from "@/lib/data/public-cache";
import {
  applyRateLimit,
  getClientIp,
  reviewWriteLimiter,
  searchLimiter,
} from "@/lib/rate-limit";
import { readPublicReviewsPage } from "@/lib/data/expert-reviews";
import { publicReviewsQuerySchema } from "@/schemas/public-reviews";
import {
  ModeratedReviewError,
  pickExistingReview,
  recomputeConsultantRating,
  resolveRatingCausePatch,
  resolveReviewableSession,
} from "@/lib/reviews";
import {
  planListWhere,
  publicExpertReviewsWhere,
  type ReviewPlan,
} from "@/lib/reviews-plan";
import { readPlanGate } from "@/lib/data/plan-reviews";
import { canViewPlanById } from "@/lib/data/plan-viewable";
import { withSerializableRetry } from "@/lib/db/serializable-retry";
import { publicCacheHeaders } from "@/lib/api/cdn-cache";
import { z } from "zod";
import { readJsonBody } from "@/lib/api/parse";
import {
  isPublicExpertProfile,
  publicProfileFacts,
} from "@/lib/profiles/public-profile";

/** The CDN keys on exactly the query keys GET reads; bounded so junk values cannot mint cache entries. */
const LIST_CACHE_HEADERS = publicCacheHeaders({
  sMaxAge: 120,
  staleWhileRevalidate: 300,
  varyQuery: [
    "rating",
    "consultantId",
    "webinarPlanId",
    "classPlanId",
    "search",
    "cursor",
  ],
});

/** A plan's list is never stored by a shared cache. */
const NO_STORE = { "Cache-Control": "private, no-store" };

/** The class or webinar plan a list asks for; the query schema allows at most one. */
function planOf(
  webinarPlanId: string | null,
  classPlanId: string | null,
): ReviewPlan | null {
  if (webinarPlanId) return { kind: "webinar", id: webinarPlanId };
  if (classPlanId) return { kind: "class", id: classPlanId };
  return null;
}

async function recordReviewRevisionIfChanged(
  tx: Tx,
  existing: {
    id: string;
    rating: number;
    reviewDescription: string | null;
    repliedAt: Date | null;
    replyDeletedAt: Date | null;
  },
  nextRating: number,
  nextDescription: string | null | undefined,
): Promise<void> {
  // Only a changed opinion is an edit; an identical re-submit is idempotent.
  const textChanged =
    existing.rating !== nextRating ||
    (existing.reviewDescription ?? null) !== (nextDescription ?? null);
  if (!textChanged) return;

  // Allocated by an atomic increment (row lock), never from the earlier read.
  const bumped = await tx.expertReview.update({
    where: { id: existing.id },
    data: { revisionNo: { increment: 1 }, editedAt: new Date() },
    select: { revisionNo: true },
  });
  await tx.expertReviewRevision.create({
    data: {
      reviewId: existing.id,
      revisionNo: bumped.revisionNo - 1,
      rating: existing.rating,
      reviewDescription: existing.reviewDescription,
      afterPublicReply:
        existing.repliedAt !== null && existing.replyDeletedAt === null,
    },
  });
}

export async function GET(req: NextRequest) {
  try {
    const limited = await applyRateLimit(searchLimiter, getClientIp(req));
    if (limited) return limited;
    const { searchParams } = new URL(req.url);
    const rating = searchParams.get("rating");
    const bounded = publicReviewsQuerySchema.safeParse({
      consultantId: searchParams.get("consultantId"),
      webinarPlanId: searchParams.get("webinarPlanId"),
      classPlanId: searchParams.get("classPlanId"),
      search: searchParams.get("search"),
      cursor: searchParams.get("cursor"),
    });
    if (!bounded.success) {
      return NextResponse.json(
        { error: "consultantId, a plan id, search or cursor is invalid" },
        { status: 400 },
      );
    }
    const {
      consultantId,
      webinarPlanId,
      classPlanId,
      search: searchTerm,
      cursor,
    } = bounded.data;

    const whereClause: Prisma.ExpertReviewWhereInput = {};

    if (rating !== null) {
      // `parseInt("4junk")` is 4 and `parseInt("abc")` is NaN; neither belongs
      // in a Prisma filter.
      const minRating = z.coerce.number().int().min(1).max(5).safeParse(rating);
      if (!minRating.success) {
        return NextResponse.json(
          { error: "rating must be an integer from 1 to 5" },
          { status: 400 },
        );
      }
      whereClause.rating = { gte: minRating.data };
    }

    if (consultantId) {
      whereClause.expertProfileId = consultantId;
    }

    let headers: Record<string, string> = LIST_CACHE_HEADERS;
    const plan = planOf(webinarPlanId, classPlanId);
    if (plan) {
      // The plan page's own gate. A plan's list is never shared-cached: visibility and the
      // anonymous rule can change at any time, and a cached copy would outlive either.
      headers = NO_STORE;
      const gate = await readPlanGate(prisma, plan);
      if (!(await canViewPlanById(gate))) {
        // Hidden answers exactly as an unknown id does, so no response says the plan exists.
        return NextResponse.json(
          { data: [], nextCursor: null },
          { status: 200, headers: NO_STORE },
        );
      }
      Object.assign(
        whereClause,
        planListWhere(plan, gate?.ratedReviewerCount ?? 0),
      );
    }

    // NO learnerProfileId filter. This route is PUBLIC (middleware.ts) and
    // CDN-cached, so an unauthenticated caller could pass any profile id and
    // read back that person's reviews — including the ones they marked
    // anonymous. Stripping `learnerProfile` from the RESPONSE does nothing
    // there: the caller supplied the identity, so the filter itself is the
    // de-anonymisation. Nothing in the app ever passed this parameter.
    // A "my reviews" surface must authenticate and derive the profile from the
    // session, not accept it from the query string.

    if (searchTerm) {
      whereClause.reviewDescription = {
        contains: searchTerm,
        mode: "insensitive",
      };
    }

    // Newest first in keyset pages; the read keeps a removed review out and uses the public allowlist.
    // A plan's list is already gated by the plan's page; any other list leaves organisation-only plans out.
    const page = await readPublicReviewsPage(
      prisma,
      plan ? whereClause : publicExpertReviewsWhere(whereClause),
      cursor,
    );
    return NextResponse.json(
      { data: page.reviews, nextCursor: page.nextCursor },
      { status: 200, headers },
    );
  } catch (error) {
    return apiError({ tag: "[Reviews.GET]", error, subsystem: "auth" });
  }
}

export async function POST(req: NextRequest) {
  try {
    const session = await getSession();
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    // 20 writes an hour: an edit is a POST too, so 5 shut out "write, tweak twice".
    const rl = await applyRateLimit(
      reviewWriteLimiter,
      `reviews:${session.user.id}`,
    );
    if (rl) return rl;

    const read = await readJsonBody(req);
    if (read.error) return read.error;
    const body = read.body;
    const result = CreateReviewSchema.safeParse(body);
    if (!result.success) {
      return NextResponse.json(
        { error: "Validation failed", details: result.error.issues },
        { status: 400 },
      );
    }
    const validatedData = result.data;

    // Reviews are always authored as the session user's own consultee profile.
    const sessionLearnerProfileId = session.user.learnerProfileId;
    if (!sessionLearnerProfileId) {
      return NextResponse.json(
        { error: "You need a consultee profile to post a review" },
        { status: 403 },
      );
    }

    // #705 — eligibility is now per SESSION, and it is what tells us who is
    // being reviewed. One message for "not yours", "not held" and "not paid":
    // distinguishing them would leak whether an appointment exists.
    const reviewable = await resolveReviewableSession(
      sessionLearnerProfileId,
      session.user.id,
      validatedData.appointmentId,
    );
    if (!reviewable) {
      return NextResponse.json(
        {
          error:
            "You can only review a session you attended and paid for, once it has taken place",
        },
        { status: 403 },
      );
    }

    // Create + rating recompute in one transaction so the denormalized
    // ConsultantProfile.rating (explore sort/filter) never drifts. Serializable
    // + retry so two concurrent reviews for the same consultant can't lose-update
    // the recomputed average (P2034 aborts one, retry then sees the committed row).
    const writeResult = await withSerializableRetry(() =>
      prisma.$transaction(
        async (tx) => {
          // The pair's review for THIS (track, event): the rule the composer uses
          // (pickExistingReview), so the form never shows a review this write would not update.
          const candidates = await tx.expertReview.findMany({
            where: {
              expertProfileId: reviewable.expertProfileId,
              learnerProfileId: sessionLearnerProfileId,
              track: reviewable.track,
              ratingUnitId: reviewable.ratingUnitId,
            },
            select: {
              id: true,
              deletedAt: true,
              removedBy: true,
              track: true,
              ratingUnitId: true,
              rating: true,
              reviewDescription: true,
              revisionNo: true,
              repliedAt: true,
              replyDeletedAt: true,
            },
          });
          const existing = pickExistingReview(
            candidates,
            reviewable.track,
            reviewable.ratingUnitId,
          );
          // An author's withdrawal is revivable; a moderation removal is not.
          const withdrawnByAuthor =
            existing !== null &&
            existing.deletedAt !== null &&
            existing.removedBy === "AUTHOR";
          if (existing?.deletedAt && !withdrawnByAuthor) {
            throw new ModeratedReviewError();
          }

          // An explicit select, never `include`: `include` returns every scalar on
          // the row, which (a) hands the author staff-only columns and (b) fails
          // with P2022 whenever the schema is pushed ahead of the deploy — the
          // documented order. Only what the notification below reads.
          const select = {
            ...publicReviewSelect,
            updatedAt: true,
            expertProfile: {
              select: {
                userId: true,
                ...publicProfileFacts,
                user: { select: { name: true } },
              },
            },
          } as const;

          let created;
          if (existing) {
            await recordReviewRevisionIfChanged(
              tx,
              existing,
              validatedData.rating,
              validatedData.reviewDescription,
            );

            created = await tx.expertReview.update({
              where: { id: existing.id },
              data: {
                rating: validatedData.rating,
                reviewDescription: validatedData.reviewDescription,
                appointmentId: reviewable.appointmentId,
                track: reviewable.track,
                ratingUnitId: reviewable.ratingUnitId,
                ...(reviewable.heldAt
                  ? { ratedOccurrenceAt: reviewable.heldAt }
                  : {}),
                isAnonymous: validatedData.isAnonymous ?? undefined,
                ...resolveRatingCausePatch(
                  validatedData.rating,
                  validatedData.ratingCause,
                ),
                ...(withdrawnByAuthor
                  ? { deletedAt: null, removedBy: null }
                  : {}),
              },
              select,
            });
          } else {
            created = await tx.expertReview.create({
              data: {
                rating: validatedData.rating,
                reviewDescription: validatedData.reviewDescription,
                expertProfileId: reviewable.expertProfileId,
                learnerProfileId: sessionLearnerProfileId,
                appointmentId: reviewable.appointmentId,
                isAnonymous: validatedData.isAnonymous ?? false,
                ...resolveRatingCausePatch(
                  validatedData.rating,
                  validatedData.ratingCause ?? null,
                ),
                track: reviewable.track,
                ratingUnitId: reviewable.ratingUnitId,
                ratedOccurrenceAt: reviewable.heldAt,
              },
              select,
            });
          }

          await recomputeConsultantRating(tx, created.expertProfileId);

          // Only a new or revived review is news; an edit must not re-notify.
          const isNew = !existing || withdrawnByAuthor;
          const reviewerName = created.isAnonymous
            ? "A verified client"
            : created.learnerProfile?.user?.name || "User";
          const reviewsInboxHref = goHref("expert", "reviews");
          let stagedReviewBell = null;
          if (isNew) {
            const triggerResult = await notifyNewReview(
              created.expertProfile.userId,
              {
                reviewerName,
                rating: created.rating,
                comment: created.reviewDescription || undefined,
                planTitle: reviewable.title,
                dashboardUrl: reviewsInboxHref,
              },
              `review-published:${created.id}:${created.updatedAt.getTime()}`,
              { tx },
            );
            stagedReviewBell = triggerResult.staged ?? null;
          }

          return {
            review: created,
            isNew,
            reviewerName,
            reviewsInboxHref,
            stagedReviewBell,
          };
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      ),
    );

    const {
      review: newReview,
      isNew,
      reviewerName,
      reviewsInboxHref,
      stagedReviewBell,
    } = writeResult;

    if (isNew) {
      const stagedReviewEmails = await stageNewReviewEmail(prisma, {
        reviewId: newReview.id,
        consultantUserId: newReview.expertProfile.userId,
        reviewerName,
        rating: newReview.rating,
        comment: newReview.reviewDescription,
        reviewUrl: reviewsInboxHref,
      }).catch(() => []);
      await flushNotificationsAfter(
        {
          bells: [stagedReviewBell],
          emails: [
            { rows: stagedReviewEmails, emailType: "NEW_REVIEW_RECEIVED" },
          ],
        },
        "reviews.create",
      );
    }

    purgeReviewSurfaces(newReview.expertProfileId);

    const { expertProfile, updatedAt: _updatedAt, ...publicRow } = newReview;
    return NextResponse.json(
      {
        ...sanitisePublicReview({
          ...publicRow,
          expertProfile: { user: expertProfile.user },
        }),
        // The author is told whether the review shows yet.
        profileIsPublic: isPublicExpertProfile(expertProfile),
      },
      { status: isNew ? 201 : 200 },
    );
  } catch (error) {
    if (error instanceof ModeratedReviewError) {
      return NextResponse.json(
        {
          error:
            "This review was removed by our moderation team and can't be edited.",
        },
        { status: 409 },
      );
    }
    // The sidecar unique (pair, track, event), lost as a find-then-create race:
    // one review per expert for 1:1, one per event for a webinar or class (#1549).
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      return NextResponse.json(
        {
          error:
            "You already have a review for this expert or event. Reload to edit the one you have.",
        },
        { status: 409 },
      );
    }
    return apiError({ tag: "[Reviews.POST]", error, subsystem: "auth" });
  }
}
