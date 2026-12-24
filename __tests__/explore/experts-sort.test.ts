/**
 * @vitest-environment node
 */

/**
 * The expert directory orders on the single published score and its distinct
 * reviewers, the two numbers the card prints.
 */

import { expect, it, vi } from "vitest";
vi.mock("../../lib/prisma", () => ({ __esModule: true, default: {} }));

import { orderByForSort } from "@/lib/data/explore-experts";

const BY_SCORE = [
  { publishedRating: { sort: "desc", nulls: "last" } },
  { ratedReviewerCount: "desc" },
];

it("Highest Rating orders on the published score, nulls last, then its reviewers", () => {
  expect(orderByForSort("rating")).toEqual(BY_SCORE);
});

it("Recommended is the rating order, then the newest profile", () => {
  expect(orderByForSort("recommended")).toEqual([
    ...BY_SCORE,
    { createdAt: "desc" },
  ]);
});

it("Most Reviews orders on distinct reviewers, the count the card prints", () => {
  expect(orderByForSort("reviewCount")).toEqual([
    { ratedReviewerCount: "desc" },
    { createdAt: "desc" },
  ]);
});

it("Recently reviewed orders on the newest counted review, not on when the score was last computed", () => {
  const trending = orderByForSort("trending");
  expect(trending).toEqual([
    { lastCountedReviewAt: { sort: "desc", nulls: "last" } },
    { ratedReviewerCount: "desc" },
  ]);
  expect(trending).not.toEqual(orderByForSort("reviewCount"));
});
