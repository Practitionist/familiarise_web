/**
 * @vitest-environment node
 */

/**
 * The moderation report dialog names the reason in plain words and warns when
 * excluding the reported review would unpublish the expert's score.
 */

import { describe, expect, it, vi } from "vitest";
const mockFindUnique = vi.hoisted(() => vi.fn());
const mockFindMany = vi.hoisted(() => vi.fn());
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    expertReview: {
      findUnique: (...a: unknown[]) => mockFindUnique(...a),
      findMany: (...a: unknown[]) => mockFindMany(...a),
    },
  },
}));

import { reportReasonLabel } from "@/lib/labels/report-reasons";
import { readExclusionDropsBelowGate } from "@/lib/moderation/review-context";
import { exclusionUnpublishesScore, type ScorableReview } from "@/lib/reviews";
import { MIN_DISTINCT_REVIEWERS } from "@/lib/reviews-display";
import { reviewers, scorable } from "../fixtures/scorable-review";

const PLAN = { kind: "class" as const, id: "class-plan-1" };

describe("reportReasonLabel", () => {
  it("labels known codes, humanises other codes and leaves prose alone", () => {
    expect(reportReasonLabel("HARASSMENT_OR_ABUSE")).toBe(
      "Harassment or abusive language",
    );
    expect(reportReasonLabel("HARASSMENT")).toBe("Harassment");
    expect(reportReasonLabel("Reported message")).toBe("Reported message");
  });
});

describe("exclusionUnpublishesScore", () => {
  const pool = (n: number) =>
    reviewers("r", n, 4).map((r, i) => ({ ...r, id: `r${i}` }));

  it("is true only when the review's reviewer holds the score exactly at the gate", () => {
    expect(exclusionUnpublishesScore(pool(MIN_DISTINCT_REVIEWERS), "r0")).toBe(
      true,
    );
    expect(
      exclusionUnpublishesScore(pool(MIN_DISTINCT_REVIEWERS + 1), "r0"),
    ).toBe(false);
    expect(
      exclusionUnpublishesScore(pool(MIN_DISTINCT_REVIEWERS), "not-counted"),
    ).toBe(false);
  });

  it("is false when the same reviewer keeps another counted review", () => {
    const counted = [
      ...pool(MIN_DISTINCT_REVIEWERS),
      { ...scorable("r-0", 2), id: "second" },
    ];
    expect(exclusionUnpublishesScore(counted, "r0")).toBe(false);
  });
});

describe("readExclusionDropsBelowGate", () => {
  const on = (expertProfileId: string, rows: ScorableReview[]) =>
    rows.map((r) => ({ ...r, expertProfileId }));

  it("counts the same reviews as the score: a free review does not hold the score above the gate", async () => {
    const counted = on("e1", reviewers("paid", MIN_DISTINCT_REVIEWERS, 4));
    mockFindUnique.mockResolvedValue(counted[0]);
    mockFindMany.mockResolvedValue([
      ...counted,
      ...on("e1", [scorable("free", 4, { paidPaise: 0 })]),
    ]);
    await expect(readExclusionDropsBelowGate(counted[0].id)).resolves.toBe(
      true,
    );
  });

  it("a review with no booking on record does not hold the score above the gate", async () => {
    const counted = on("e1", reviewers("paid", MIN_DISTINCT_REVIEWERS, 4));
    mockFindUnique.mockResolvedValue(counted[0]);
    mockFindMany.mockResolvedValue([
      ...counted,
      { ...on("e1", [scorable("legacy", 4)])[0], appointmentId: null },
    ]);
    await expect(readExclusionDropsBelowGate(counted[0].id)).resolves.toBe(
      true,
    );
  });

  it("answers for the review's class plan: its plan drops below the gate while the expert's score stays published", async () => {
    const planReviews = on(
      "e1",
      reviewers("attendee", MIN_DISTINCT_REVIEWERS, 5, { plan: PLAN }),
    );
    mockFindUnique.mockResolvedValue(planReviews[0]);
    mockFindMany.mockResolvedValue([
      ...planReviews,
      ...on("e1", reviewers("client", 3, 4)),
    ]);
    await expect(readExclusionDropsBelowGate(planReviews[0].id)).resolves.toBe(
      true,
    );
    const where = mockFindMany.mock.calls.at(-1)?.[0].where;
    expect(where.OR[1]).toEqual({
      appointment: { OR: [{ class: { classPlanId: { in: [PLAN.id] } } }] },
    });
  });

  it("is false when neither the expert's score nor the plan's would drop", async () => {
    const planReviews = on(
      "e1",
      reviewers("attendee", MIN_DISTINCT_REVIEWERS + 1, 5, { plan: PLAN }),
    );
    mockFindUnique.mockResolvedValue(planReviews[0]);
    mockFindMany.mockResolvedValue(planReviews);
    await expect(readExclusionDropsBelowGate(planReviews[0].id)).resolves.toBe(
      false,
    );
  });
});
