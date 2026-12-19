/**
 * The pure display side of the published scores. Its own module importing only
 * types, so a client component can use it without bundling the Prisma client.
 */
import type { Prisma } from "@prisma/client";

/**
 * A score publishes once this many distinct reviewers count toward it: one
 * platform-wide code constant, so every surface and the policy page agree.
 */
export const MIN_DISTINCT_REVIEWERS = 5;

/** The Prisma `orderBy` for "best rated" on a person-level list: the published score, nulls last, then its reviewer count. */
export const PERSON_SCORE_ORDER: Prisma.ExpertProfileOrderByWithRelationInput[] =
  [
    { publishedRating: { sort: "desc", nulls: "last" } },
    { ratedReviewerCount: "desc" },
  ];

/** The Prisma `where` for "published score ≥ min" on a person-level list. */
export function personScoreAtLeast(
  min: number,
): Prisma.ExpertProfileWhereInput {
  return { publishedRating: { gte: min } };
}

const plural = (count: number, noun: string) =>
  `${count} ${noun}${count === 1 ? "" : "s"}`;

/** "1 reviewer" or "N reviewers": the distinct people a score rests on. */
export function reviewerCountLabel(count: number): string {
  return plural(count, "reviewer");
}

/** What every public surface says in place of a score that has not published, whatever its reviewer count. */
export const NOT_ENOUGH_RATINGS = "Not enough ratings yet";

/** The line beside a card's star: its reviewers once published, otherwise NOT_ENOUGH_RATINGS. */
export function publicScoreCaption(
  published: number | null,
  reviewers: number,
): string {
  return published === null
    ? NOT_ENOUGH_RATINGS
    : reviewerCountLabel(reviewers);
}

/** The expert's own view of their score: "From N reviewers", or "N of 5 reviewers" below the gate. */
export function scoreProgressLabel(
  published: number | null,
  reviewers: number,
): string {
  return published === null
    ? `${reviewers} of ${plural(MIN_DISTINCT_REVIEWERS, "reviewer")}`
    : `From ${reviewerCountLabel(reviewers)}`;
}

/** Beside a review list both numbers are labelled: "from 6 reviewers · 9 reviews". */
export function scoreCountsLabel(reviewers: number, reviews: number): string {
  return `from ${reviewerCountLabel(reviewers)} · ${plural(reviews, "review")}`;
}

/** Under a plan's list: the anonymous reviews its rating counts but its list withholds until the gate. */
export function withheldAnonymousLabel(count: number): string {
  const verb = count === 1 ? "is" : "are";
  return `${plural(count, "anonymous review")} ${verb} counted in the rating and listed once ${MIN_DISTINCT_REVIEWERS} reviewers have rated this.`;
}

/** Star ratings, highest first: the order the profile's breakdown lists them in. */
export const STAR_VALUES = [5, 4, 3, 2, 1] as const;
export type StarValue = (typeof STAR_VALUES)[number];

/** How many live reviews hold each star rating. */
export type StarBreakdown = Record<StarValue, number>;
