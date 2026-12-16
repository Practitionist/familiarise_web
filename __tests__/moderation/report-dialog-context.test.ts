/**
 * @jest-environment node
 */

/**
 * The moderation report dialog names the reason in plain words and warns when
 * excluding the reported review would unpublish the expert's score.
 */

const mockFindMany = jest.fn();
jest.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    expertReview: {
      findUnique: async () => ({ expertProfileId: "e1" }),
      findMany: (...a: unknown[]) => mockFindMany(...a),
    },
  },
}));

import { reportReasonLabel } from "@/lib/labels/report-reasons";
import { readExclusionDropsBelowGate } from "@/lib/moderation/review-context";
import {
  MIN_RATED_CLIENTS_ONE_TO_ONE,
  exclusionUnpublishesScore,
} from "@/lib/reviews";
import { engagementPayment } from "../fixtures/review-engagement";

const oneToOne = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    id: `r${i}`,
    rating: 4,
    track: "ONE_TO_ONE" as const,
    ratingUnitId: null,
  }));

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
  it("is true only when the review holds the track exactly at the gate", () => {
    expect(
      exclusionUnpublishesScore(oneToOne(MIN_RATED_CLIENTS_ONE_TO_ONE), "r0"),
    ).toBe(true);
    expect(
      exclusionUnpublishesScore(
        oneToOne(MIN_RATED_CLIENTS_ONE_TO_ONE + 1),
        "r0",
      ),
    ).toBe(false);
    expect(
      exclusionUnpublishesScore(
        oneToOne(MIN_RATED_CLIENTS_ONE_TO_ONE),
        "not-counted",
      ),
    ).toBe(false);
  });
});

describe("readExclusionDropsBelowGate", () => {
  const review = (id: string, amountPaise: number) => ({
    id,
    rating: 4,
    track: "ONE_TO_ONE" as const,
    ratingUnitId: null,
    excludedFromAggregateAt: null,
    appointmentId: `appt-${id}` as string | null,
    appointment: {
      payments: [engagementPayment(`appt-${id}`, amountPaise)],
    } as { payments: ReturnType<typeof engagementPayment>[] } | null,
    learnerProfile: { user: { payments: [] } },
  });
  const paidQuorum = () =>
    Array.from({ length: MIN_RATED_CLIENTS_ONE_TO_ONE }, (_, i) =>
      review(`r${i}`, 100_000),
    );

  it("counts the same reviews as the score: a free review does not hold the track above the gate", async () => {
    mockFindMany.mockResolvedValue([...paidQuorum(), review("free", 0)]);
    await expect(readExclusionDropsBelowGate("r0")).resolves.toBe(true);
  });

  it("a review with no booking on record does not hold the track above the gate", async () => {
    mockFindMany.mockResolvedValue([
      ...paidQuorum(),
      { ...review("legacy", 100_000), appointmentId: null, appointment: null },
    ]);
    await expect(readExclusionDropsBelowGate("r0")).resolves.toBe(true);
  });
});
