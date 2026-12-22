import "server-only";

import type { Prisma, ReviewTrack } from "@prisma/client";

import prisma, { type PrismaLike } from "@/lib/prisma";
import {
  NEEDS_REPLY_WHERE,
  countReviewsNeedingReply,
} from "@/lib/reviews-needs-reply";
import {
  engagementPaymentSelect,
  reviewEngagementTag,
  seatPaymentsArgs,
  type ReviewEngagementTag,
} from "@/lib/reviews-engagement";

/**
 * Owner-only, so it lives outside lib/data: the #1300 allowlist pin globs
 * lib/data for PUBLIC review loaders, and this read also needs the reply
 * moderation actor. Anonymity is enforced in `toOwnReviewRow` below.
 *
 * The consultant's own Reviews inbox: every live review of them, newest
 * first, with their published score and each hosted plan's. An
 * anonymous reviewer stays anonymous here too: no name and no offering, which
 * would name them to the one person who knows who booked what.
 */

export const REVIEWS_PAGE_SIZE = 20;

export interface OwnReviewRow {
  id: string;
  rating: number;
  body: string | null;
  createdAt: string;
  editedAt: string | null;
  editCount: number;
  isOrgSponsored: boolean;
  track: ReviewTrack | null;
  /** "FREE" or "REFUNDED" when the engagement does not count toward the score; null on an anonymous row. */
  engagement: ReviewEngagementTag | null;
  reviewer: { name: string | null; image: string | null } | null;
  offeringTitle: string | null;
  reply: { body: string; repliedAt: string | null } | null;
  /** Moderation took the last reply down; only support can reopen it. */
  replyRemovedByModeration: boolean;
}

/** One of the expert's own live class or webinar plans with its score. */
export interface OwnPlanScore {
  kind: "webinar" | "class";
  id: string;
  title: string;
  /** NULL below the reviewer gate, never zero. */
  publishedRating: number | null;
  ratedReviewerCount: number;
}

/** The expert's person score and the score of each plan they host. */
export interface OwnScores {
  publishedRating: number | null;
  ratedReviewerCount: number;
  plans: OwnPlanScore[];
}

export interface OwnReviewsPage {
  rows: OwnReviewRow[];
  nextCursor: string | null;
  /** First page only: the published scores and the reviews awaiting a reply. */
  summary?: OwnScores & { needsReply: number };
}

const PLAN_SCORE_ARGS = {
  // An archived plan's page is gone, so its line would link nowhere.
  where: { archivedAt: null },
  orderBy: [{ createdAt: "desc" as const }, { id: "desc" as const }],
  select: {
    id: true,
    title: true,
    publishedRating: true,
    ratedReviewerCount: true,
  } as const,
};

/** The plans this expert hosts, not the ones they co-present, in one joined read with their own score. */
export async function readOwnScores(
  db: PrismaLike,
  expertProfileId: string,
): Promise<OwnScores> {
  const profile = await db.expertProfile.findUnique({
    relationLoadStrategy: "join",
    where: { id: expertProfileId },
    select: {
      publishedRating: true,
      ratedReviewerCount: true,
      webinarPlans: PLAN_SCORE_ARGS,
      classPlans: PLAN_SCORE_ARGS,
    },
  });
  if (!profile)
    return { publishedRating: null, ratedReviewerCount: 0, plans: [] };
  return {
    publishedRating: profile.publishedRating,
    ratedReviewerCount: profile.ratedReviewerCount,
    plans: [
      ...profile.webinarPlans.map((p) => ({ kind: "webinar" as const, ...p })),
      ...profile.classPlans.map((p) => ({ kind: "class" as const, ...p })),
    ],
  };
}

const ROW_SELECT = {
  id: true,
  rating: true,
  reviewDescription: true,
  createdAt: true,
  editedAt: true,
  revisionNo: true,
  isAnonymous: true,
  track: true,
  appointmentId: true,
  replyBody: true,
  repliedAt: true,
  replyDeletedAt: true,
  replyRemovedBy: true,
  learnerProfile: {
    select: {
      user: {
        select: { name: true, image: true, payments: seatPaymentsArgs },
      },
    },
  },
  appointment: {
    select: {
      organizationId: true,
      payments: {
        select: { organizationId: true, ...engagementPaymentSelect },
      },
      consultation: {
        select: { consultationPlan: { select: { title: true } } },
      },
      mentorship: {
        select: { mentorshipPlan: { select: { title: true } } },
      },
      webinar: { select: { webinarPlan: { select: { title: true } } } },
      class: { select: { classPlan: { select: { title: true } } } },
    },
  },
} satisfies Prisma.ExpertReviewSelect;

type ReviewRecord = Prisma.ExpertReviewGetPayload<{
  select: typeof ROW_SELECT;
}>;

function offeringTitle(appointment: ReviewRecord["appointment"]) {
  return (
    appointment?.consultation?.consultationPlan.title ??
    appointment?.mentorship?.mentorshipPlan.title ??
    appointment?.webinar?.webinarPlan.title ??
    appointment?.class?.classPlan.title ??
    null
  );
}

export function toOwnReviewRow(r: ReviewRecord): OwnReviewRow {
  const replyLive = r.replyBody !== null && r.replyDeletedAt === null;
  const isOrgSponsored = Boolean(
    r.appointment?.organizationId ||
    r.appointment?.payments?.some((p) => Boolean(p.organizationId)),
  );
  return {
    id: r.id,
    rating: r.rating,
    body: r.reviewDescription,
    createdAt: r.createdAt.toISOString(),
    editedAt: r.editedAt?.toISOString() ?? null,
    editCount: Math.max(0, (r.revisionNo ?? 1) - 1),
    isOrgSponsored,
    track: r.track,
    // The tag would tell the expert which booking an anonymous review is about.
    engagement: r.isAnonymous ? null : reviewEngagementTag(r),
    reviewer: r.isAnonymous
      ? null
      : {
          name: r.learnerProfile.user.name,
          image: r.learnerProfile.user.image,
        },
    offeringTitle: r.isAnonymous ? null : offeringTitle(r.appointment),
    reply: replyLive
      ? {
          body: r.replyBody ?? "",
          repliedAt: r.repliedAt?.toISOString() ?? null,
        }
      : null,
    replyRemovedByModeration:
      r.replyDeletedAt !== null && r.replyRemovedBy === "MODERATION",
  };
}

export async function readOwnReviews(args: {
  expertProfileId: string;
  cursor?: string | null;
  rating?: number | null;
  track?: ReviewTrack | null;
  needsReply?: boolean;
  limit?: number;
}): Promise<OwnReviewsPage> {
  const limit = args.limit ?? REVIEWS_PAGE_SIZE;
  const base: Prisma.ExpertReviewWhereInput = {
    expertProfileId: args.expertProfileId,
    // #693 — a review moderation removed is gone for its subject too.
    deletedAt: null,
  };
  const records = await prisma.expertReview.findMany({
    relationLoadStrategy: "join",
    where: {
      ...base,
      ...(args.rating ? { rating: args.rating } : {}),
      ...(args.track ? { track: args.track } : {}),
      ...(args.needsReply ? NEEDS_REPLY_WHERE : {}),
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: limit + 1,
    ...(args.cursor ? { cursor: { id: args.cursor }, skip: 1 } : {}),
    select: ROW_SELECT,
  });
  const page = records.slice(0, limit);
  const result: OwnReviewsPage = {
    rows: page.map(toOwnReviewRow),
    nextCursor: records.length > limit ? (page.at(-1)?.id ?? null) : null,
  };
  if (args.cursor) return result;

  const scores = await readOwnScores(prisma, args.expertProfileId);
  const needsReply = await countReviewsNeedingReply(args.expertProfileId);
  result.summary = { ...scores, needsReply };
  return result;
}
