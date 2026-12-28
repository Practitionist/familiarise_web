/**
 * @vitest-environment node
 */

/**
 * #1549 / #1562 — two rules the review write paths share.
 *
 *   1. `pickExistingReview` is the ONE rule for "which of my reviews of this
 *      expert is the one this session edits": the row keyed on (track, event),
 *      never the other track's row. The
 *      composer and the POST route both call it, so the form never shows a review
 *      the write would not update.
 *   2. A staff takedown of a reply stamps `replyRemovedBy = MODERATION` and
 *      writes exactly one `ModerationAction`; the expert's own withdrawal
 *      stamps AUTHOR and writes none (it is not a staff act).
 */

import {
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
  type MockedFunction,
} from "vitest";
vi.mock("@sentry/nextjs", () => ({
  __esModule: true,
  captureException: vi.fn(),
}));

vi.mock("../../lib/auth-helpers", () => ({
  __esModule: true,
  requireApiAuth: vi.fn(),
  isPrivileged: (role?: string | null) => role === "ADMIN" || role === "STAFF",
}));

vi.mock("../../lib/data/public-cache", () => ({
  __esModule: true,
  purgeReviewSurfaces: vi.fn(),
}));

vi.mock("../../lib/rate-limit", () => ({
  __esModule: true,
  applyRateLimit: vi.fn(async () => null),
  reviewWriteLimiter: {},
}));

vi.mock("../../lib/prisma", () => {
  const expertReview = { findUnique: vi.fn(), updateMany: vi.fn() };
  const moderationAction = { create: vi.fn() };
  const opsActionLog = { create: vi.fn() };
  return {
    __esModule: true,
    default: {
      expertReview,
      moderationAction,
      // The route runs the CAS and the audit insert in one transaction.
      $transaction: vi.fn(async (fn: (tx: unknown) => unknown) =>
        fn({ expertReview, moderationAction, opsActionLog }),
      ),
    },
  };
});

import { NextRequest } from "next/server";
import prisma from "../../lib/prisma";
import { requireApiAuth } from "../../lib/auth-helpers";
import { pickExistingReview } from "../../lib/reviews";
import { DELETE } from "../../app/api/user/reviews/[id]/reply/route";

const mockedAuth = requireApiAuth as MockedFunction<typeof requireApiAuth>;
const mockedFindUnique = prisma.expertReview.findUnique as MockedFunction<
  typeof prisma.expertReview.findUnique
>;
const updateMany = prisma.expertReview.updateMany as Mock;
const actionCreate = prisma.moderationAction.create as Mock;

describe("pickExistingReview (#1549)", () => {
  const oneToOne = {
    id: "r1",
    track: "ONE_TO_ONE" as const,
    ratingUnitId: null,
  };
  const webinarA = {
    id: "r2",
    track: "GROUP" as const,
    ratingUnitId: "webinar:a",
  };

  it("keys 1:1 by track and GROUP by event, never crossing tracks", () => {
    const rows = [oneToOne, webinarA];
    expect(pickExistingReview(rows, "ONE_TO_ONE", null)?.id).toBe("r1");
    expect(pickExistingReview(rows, "GROUP", "webinar:a")?.id).toBe("r2");
    // A second webinar is a new row, not an edit of the first one's review.
    expect(pickExistingReview(rows, "GROUP", "webinar:b")).toBeNull();
  });
});

describe("reply takedown attribution (#1562)", () => {
  const review = {
    id: "rev-1",
    deletedAt: null,
    replyDeletedAt: null,
    replyRemovedBy: null,
    expertProfileId: "cp-1",
    expertProfile: { userId: "expert-user" },
  };
  const call = () =>
    DELETE(new NextRequest("http://x/api/user/reviews/rev-1/reply"), {
      params: Promise.resolve({ id: "rev-1" }),
    });

  beforeEach(() => {
    vi.clearAllMocks();
    mockedFindUnique.mockResolvedValue(review as never);
    updateMany.mockResolvedValue({ count: 1 });
  });

  it("staff: MODERATION plus exactly one audit row naming the review", async () => {
    mockedAuth.mockResolvedValue({
      session: { user: { id: "staff-1", role: "STAFF" } },
    } as never);
    const res = await call();
    expect(res.status).toBe(200);
    expect(updateMany.mock.calls[0][0].data.replyRemovedBy).toBe("MODERATION");
    expect(actionCreate).toHaveBeenCalledTimes(1);
    expect(actionCreate.mock.calls[0][0].data).toMatchObject({
      actionType: "REVIEW_REPLY_REMOVED",
      reviewId: "rev-1",
      takenById: "staff-1",
    });
  });

  it("staff replay: a CAS miss writes no audit row and still answers 200", async () => {
    // Two staff acting at once: the loser's updateMany moves nothing, so there
    // is nothing to audit — the insert is gated on the CAS, not on the role.
    mockedAuth.mockResolvedValue({
      session: { user: { id: "staff-2", role: "STAFF" } },
    } as never);
    updateMany.mockResolvedValue({ count: 0 });
    const res = await call();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: { removed: false } });
    expect(actionCreate).not.toHaveBeenCalled();
  });

  it("the expert: AUTHOR and no audit row", async () => {
    mockedAuth.mockResolvedValue({
      session: { user: { id: "expert-user", role: "EXPERT" } },
    } as never);
    const res = await call();
    expect(res.status).toBe(200);
    expect(updateMany.mock.calls[0][0].data.replyRemovedBy).toBe("AUTHOR");
    expect(actionCreate).not.toHaveBeenCalled();
  });
});
