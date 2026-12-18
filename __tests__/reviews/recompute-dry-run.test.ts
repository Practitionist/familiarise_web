/**
 * @jest-environment node
 */

/** `npm run db:recompute-ratings -- --dry-run` runs the real scorer and writes nothing, plan scores included. */
jest.mock("@/lib/prisma", () => {
  const { reviewers } = jest.requireActual("../fixtures/scorable-review");
  const plan = { kind: "class", id: "class-plan-1" };
  return {
    __esModule: true,
    default: {
      expertProfile: {
        findMany: jest
          .fn()
          .mockResolvedValue([
            { id: "expert-1", publishedRating: null, ratedReviewerCount: 0 },
          ]),
      },
      expertReview: {
        findMany: jest
          .fn()
          .mockResolvedValue(reviewers("attendee", 5, 4, { plan })),
      },
      $executeRaw: jest.fn(),
      $transaction: jest.fn(),
    },
  };
});

import prisma from "@/lib/prisma";
import { recomputeAllConsultantRatings } from "@/lib/reviews-recompute";

it("diffs the profile score and issues no write for the expert or their plans", async () => {
  const result = await recomputeAllConsultantRatings({ dryRun: true });

  expect(result).toMatchObject({ profiles: 1, recomputed: 0, wouldChange: 1 });
  expect(result.failed).toEqual([]);
  expect(jest.mocked(prisma.$executeRaw)).not.toHaveBeenCalled();
  expect(jest.mocked(prisma.$transaction)).not.toHaveBeenCalled();
});
