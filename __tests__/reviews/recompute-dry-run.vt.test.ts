/**
 * @vitest-environment node
 */

/** `npm run db:recompute-ratings -- --dry-run` runs the real scorer and writes nothing, plan scores included. */
import { expect, it, vi } from "vitest";
vi.mock("@/lib/prisma", async () => {
  const { reviewers } = await vi.importActual<
    typeof import("../fixtures/scorable-review")
  >("../fixtures/scorable-review");
  const plan = { kind: "class", id: "class-plan-1" } as const;
  return {
    __esModule: true,
    default: {
      expertProfile: {
        findMany: vi
          .fn()
          .mockResolvedValue([
            { id: "expert-1", publishedRating: null, ratedReviewerCount: 0 },
          ]),
      },
      expertReview: {
        findMany: vi
          .fn()
          .mockResolvedValue(reviewers("attendee", 5, 4, { plan })),
      },
      $executeRaw: vi.fn(),
      $transaction: vi.fn(),
    },
  };
});

import prisma from "@/lib/prisma";
import { recomputeAllConsultantRatings } from "@/lib/reviews-recompute";

it("diffs the profile score and issues no write for the expert or their plans", async () => {
  const result = await recomputeAllConsultantRatings({ dryRun: true });

  expect(result).toMatchObject({ profiles: 1, recomputed: 0, wouldChange: 1 });
  expect(result.failed).toEqual([]);
  expect(vi.mocked(prisma.$executeRaw, { deep: true })).not.toHaveBeenCalled();
  expect(vi.mocked(prisma.$transaction, { deep: true })).not.toHaveBeenCalled();
});
