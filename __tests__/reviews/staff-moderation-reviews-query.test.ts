/**
 * @jest-environment node
 */

/**
 * #1300 — the moderation queue's query parameters are validated before they
 * reach Prisma. `parseInt("abc")` is NaN, which Prisma rejects as `skip`, so a
 * typo in the page number used to surface as a 500 rather than a 400; and
 * `limit` had no ceiling.
 */

jest.mock("@sentry/nextjs", () => ({
  __esModule: true,
  captureException: jest.fn(),
}));

jest.mock("../../lib/auth-helpers", () => ({
  __esModule: true,
  requireBackofficeSurface: jest.fn(),
}));

jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    expertReview: {
      findMany: jest.fn(),
      count: jest.fn(),
      groupBy: jest.fn(),
    },
  },
}));

import { NextRequest } from "next/server";
import { requireBackofficeSurface } from "../../lib/auth-helpers";
import prisma from "../../lib/prisma";
import { GET } from "../../app/api/staff/moderation/reviews/route";

const mockedAuth = requireBackofficeSurface as jest.Mock;
const mockedFindMany = prisma.expertReview.findMany as jest.Mock;
const mockedCount = prisma.expertReview.count as jest.Mock;
const mockedGroupBy = prisma.expertReview.groupBy as jest.Mock;

function request(query: string) {
  return new NextRequest(
    `http://localhost/api/staff/moderation/reviews${query}`,
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  mockedAuth.mockResolvedValue({
    session: { user: { id: "s1", role: "STAFF" } },
  });
  mockedFindMany.mockResolvedValue([]);
  mockedCount.mockResolvedValue(0);
  mockedGroupBy.mockResolvedValue([]);
});

describe("GET /api/staff/moderation/reviews query validation", () => {
  it("reads a non-numeric page as page 1, so Prisma never sees NaN", async () => {
    const res = await GET(request("?page=abc"));
    expect(res.status).toBe(200);
    expect(mockedFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ skip: 0, take: 20 }),
    );
  });

  it("lists and counts only reviews that carry a pending report", async () => {
    const res = await GET(request(""));
    expect(res.status).toBe(200);
    const reported = { moderationReports: { some: { status: "PENDING" } } };
    expect(mockedFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: reported }),
    );
    expect(mockedCount).toHaveBeenCalledWith({ where: reported });
  });

  it("clamps the page size to 100", async () => {
    const res = await GET(request("?limit=5000"));
    expect(res.status).toBe(200);
    expect(mockedFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: 100 }),
    );
  });

  it("rejects a rating bound outside 1..5", async () => {
    const res = await GET(request("?minRating=0"));
    expect(res.status).toBe(400);
  });

  it("defaults page and limit, and passes only validated numbers to Prisma", async () => {
    const res = await GET(request("?minRating=2&maxRating=4"));
    expect(res.status).toBe(200);
    expect(mockedFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          moderationReports: { some: { status: "PENDING" } },
          rating: { gte: 2, lte: 4 },
        },
        skip: 0,
        take: 20,
      }),
    );
  });
});

describe("GET /api/staff/moderation/reviews reviewer identity", () => {
  it("neither reads nor returns the reviewer's email", async () => {
    mockedFindMany.mockResolvedValue([
      {
        id: "rev-1",
        rating: 5,
        reviewDescription: "Great",
        consultantProfile: {
          id: "cp-1",
          user: { name: "Hannah", email: "h@x.test", image: null },
        },
        learnerProfile: { id: "cee-1", user: { name: "Priya", image: null } },
        createdAt: new Date("2026-11-01T00:00:00Z"),
        moderationActions: [],
      },
    ]);
    mockedCount.mockResolvedValue(1);
    const res = await GET(request(""));
    expect(res.status).toBe(200);
    const select = mockedFindMany.mock.calls[0][0].select;
    expect(select.learnerProfile.select.user.select).not.toHaveProperty(
      "email",
    );
    const [review] = (await res.json()).reviews;
    expect(review.reviewer).toEqual({
      profileId: "cee-1",
      name: "Priya",
      image: null,
    });
  });
});
