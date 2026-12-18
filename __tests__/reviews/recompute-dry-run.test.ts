/**
 * @jest-environment node
 */

/** `npm run db:recompute-ratings -- --dry-run` runs the real scorer and writes nothing, plan scores included. */
jest.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    expertProfile: { findMany: jest.fn() },
    expertReview: { findMany: jest.fn() },
    $executeRaw: jest.fn(),
    $transaction: jest.fn(),
  },
}));

import prisma from "@/lib/prisma";
import { recomputeAllConsultantRatings } from "@/lib/reviews-recompute";
import { reviewers } from "../fixtures/scorable-review";

const mockDb = prisma as unknown as Record<string, Record<string, jest.Mock>> &
  Record<"$executeRaw" | "$transaction", jest.Mock>;

it("diffs the profile score and issues no write for the expert or their plans", async () => {
  const plan = { kind: "class" as const, id: "class-plan-1" };
  const rows = reviewers("attendee", 5, 4, { plan });
  mockDb.expertProfile.findMany.mockResolvedValue([
    { id: "expert-1", publishedRating: null, ratedReviewerCount: 0 },
  ]);
  mockDb.expertReview.findMany.mockResolvedValue(rows);

  const result = await recomputeAllConsultantRatings({ dryRun: true });

  expect(result).toMatchObject({ profiles: 1, recomputed: 0, wouldChange: 1 });
  expect(result.failed).toEqual([]);
  expect(mockDb.$executeRaw).not.toHaveBeenCalled();
  expect(mockDb.$transaction).not.toHaveBeenCalled();
});
