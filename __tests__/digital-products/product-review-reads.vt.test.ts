/**
 * @vitest-environment node
 */

/**
 * What every reader of a product review returns: the reviewer's display name,
 * the cards' rating from one grouped read over the page's products, the
 * library's own review and permission from its select, the seller line, and a
 * later page's cursor, taken from the scan even when its reviews went away.
 * An average is published only from five distinct buyers.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
vi.mock("react", async () => ({
  ...(await vi.importActual<typeof import("react")>("react")),
  cache: <T>(fn: T) => fn,
}));
vi.mock("next/cache", () => ({
  unstable_cache: <T>(fn: T) => fn,
  revalidatePath: vi.fn(),
  revalidateTag: vi.fn(),
}));
vi.mock("../../lib/digital-products/buyer-files", () => ({
  readBuyerFiles: async () => new Map(),
}));

const mockGroupBy = vi.hoisted(() => vi.fn());
const mockPurchases = vi.hoisted(() => vi.fn());
const mockScan = vi.hoisted(() => vi.fn());
const mockReviewRows = vi.hoisted(() => vi.fn());
const mockAggregate = vi.hoisted(() => vi.fn());
const card = vi.hoisted(() => (id: string) => ({
  id,
  slug: id,
  title: id,
  subtitle: null,
  category: "DOCUMENT",
  pricePaise: 0,
  coverImagePath: null,
  _count: { assets: 1 },
  publishedAt: new Date("2026-10-01T00:00:00Z"),
  priceChanges: [],
  expertProfile: {
    id: "cp_1",
    headline: null,
    user: { name: "Asha", image: null },
  },
  organization: null,
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    digitalProduct: {
      findMany: async () => [card("dp_rated"), card("dp_new")],
      count: async () => 2,
    },
    digitalProductReview: {
      aggregate: (...a: unknown[]) => mockAggregate(...a),
      groupBy: (...a: unknown[]) => mockGroupBy(...a),
      findMany: (...a: unknown[]) => mockReviewRows(...a),
    },
    $queryRaw: (...a: unknown[]) => mockScan(...a),
    digitalProductPurchase: {
      findMany: (...a: unknown[]) => mockPurchases(...a),
    },
  },
}));

import {
  buyerReviewState,
  reviewerDisplayName,
  sellerSalesText,
} from "../../lib/digital-products/review-display";
import {
  getConsultantDigitalProducts,
  listPublicDigitalProducts,
} from "../../lib/data/digital-products-public";
import { readDigitalProductLibrary } from "../../lib/data/digital-product-library";
import { parseProductsQuery } from "../../lib/explore/products-query";
import {
  readProductReviews,
  readProductReviewsAfter,
} from "../../lib/data/digital-product-reviews";

beforeEach(() => {
  mockGroupBy.mockReset();
  mockGroupBy.mockResolvedValue([
    { productId: "dp_rated", _avg: { rating: 4.666 }, _count: { _all: 5 } },
    { productId: "dp_new", _avg: { rating: 5 }, _count: { _all: 4 } },
  ]);
});

describe("reviewerDisplayName", () => {
  it.each([
    [{ name: "Priya Sharma", erasedAt: null }, "Priya S."],
    [{ name: "  Priya  Rani sharma ", erasedAt: null }, "Priya S."],
    [{ name: "Priya", erasedAt: null }, "Priya"],
    [{ name: "", erasedAt: null }, "Buyer"],
    [{ name: "Erased User 1a2b3c", erasedAt: new Date() }, "Deleted user"],
  ])("shows %j as %j", (author, shown) => {
    expect(reviewerDisplayName(author)).toBe(shown);
  });
});

describe("the cards' rating", () => {
  it("comes from one grouped read over the listed products; under five buyers it carries null", async () => {
    const page = await listPublicDigitalProducts(parseProductsQuery({}));
    expect(mockGroupBy).toHaveBeenCalledTimes(1);
    expect(mockGroupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        by: ["productId"],
        where: { productId: { in: ["dp_rated", "dp_new"] }, removedAt: null },
      }),
    );
    expect(page.items.map((i) => [i.id, i.rating])).toEqual([
      ["dp_rated", { average: 4.7, count: 5 }],
      ["dp_new", null],
    ]);
  });

  it("is on the expert profile's and the organisation page's cards too", async () => {
    const cards = await getConsultantDigitalProducts("cp_1");
    expect(mockGroupBy).toHaveBeenCalledTimes(1);
    expect(cards.find((c) => c.id === "dp_rated")?.rating).toEqual({
      average: 4.7,
      count: 5,
    });
  });
});

describe("the library's own review", () => {
  const purchase = (over: Record<string, unknown>) => ({
    id: "dpp_1",
    productId: "dp_1",
    createdAt: new Date(),
    amountPaise: 50_000,
    firstDownloadedAt: null,
    ...over,
    product: {
      id: "dp_1",
      slug: "guide",
      title: "Guide",
      category: "DOCUMENT",
      coverImagePath: null,
      takenDownAt: null,
      expertProfile: { user: { name: "Asha" } },
      organization: null,
      reviews: [],
      ...(over.product as object),
    },
  });

  it("selects only the caller's review and maps it to the control's state", async () => {
    mockPurchases.mockResolvedValue([
      purchase({ firstDownloadedAt: null }),
      purchase({ id: "dpp_2", firstDownloadedAt: new Date() }),
      purchase({
        id: "dpp_3",
        product: { reviews: [{ rating: 2, body: "Meh", removedAt: null }] },
      }),
      purchase({
        id: "dpp_4",
        firstDownloadedAt: new Date(),
        product: { reviews: [{ rating: 1, body: "x", removedAt: new Date() }] },
      }),
    ]);
    const items = await readDigitalProductLibrary("u_buyer");
    const select = mockPurchases.mock.calls[0][0].select.product.select.reviews;
    expect(select).toEqual({
      where: { buyerId: "u_buyer" },
      orderBy: { createdAt: "desc" },
      take: 1,
      select: { rating: true, body: true, removedAt: true },
    });
    expect(
      items.map(({ review, canReview }) => ({ review, canReview })),
    ).toEqual([
      { review: null, canReview: false },
      { review: null, canReview: true },
      { review: { rating: 2, body: "Meh", removed: false }, canReview: true },
      { review: { rating: 1, body: "x", removed: true }, canReview: false },
    ]);
  });
});

describe("the seller line and the buyer state", () => {
  it("shows paid sales from the first one and nothing at zero", () => {
    expect(sellerSalesText(0)).toBe("");
    expect(sellerSalesText(1)).toBe(" · 1 product sale");
    expect(sellerSalesText(1204)).toBe(" · 1,204 product sales");
  });

  it("keeps a refunded buyer's review editable", () => {
    expect(
      buyerReviewState({ rating: 3, body: null, removedAt: null }, false),
    ).toEqual({
      review: { rating: 3, body: null, removed: false },
      canReview: true,
    });
  });
});

describe("a later page of reviews", () => {
  const at = (i: number) => new Date(Date.UTC(2026, 10, 30, 0, 0, 60 - i));
  const scanned = Array.from({ length: 21 }, (_, i) => ({
    id: `01a25518-8500-7000-8000-${String(i + 1).padStart(12, "0")}`,
    createdAt: at(i + 1),
  }));
  const row = (i: number) => ({
    id: `01a25518-8500-7000-8000-${String(i).padStart(12, "0")}`,
    rating: 4,
    body: null,
    revisionNo: 1,
    createdAt: at(i),
    replyBody: null,
    repliedAt: null,
    replyRemovedAt: null,
    reportedAt: null,
    buyer: { name: "Priya Sharma", erasedAt: null },
  });

  it("keeps the cursor at the scan's last review when the page's reviews went away before they were read", async () => {
    mockScan.mockResolvedValue(scanned);
    mockReviewRows.mockResolvedValue([]);
    const page = await readProductReviewsAfter(
      "dp_1",
      `${Date.now()}~01a25518-8500-7000-8000-000000000000`,
    );
    expect(page.reviews).toEqual([]);
    expect(page.nextCursor).toBe(
      `${at(20).getTime()}~01a25518-8500-7000-8000-000000000020`,
    );
  });

  it("keeps the cursor at the scan's last review when only that one went away", async () => {
    mockScan.mockResolvedValue(scanned);
    mockReviewRows.mockResolvedValue(
      Array.from({ length: 19 }, (_, i) => row(i + 1)),
    );
    const page = await readProductReviewsAfter(
      "dp_1",
      `${Date.now()}~01a25518-8500-7000-8000-000000000000`,
    );
    expect(page.reviews).toHaveLength(19);
    expect(page.nextCursor).toBe(
      `${at(20).getTime()}~01a25518-8500-7000-8000-000000000020`,
    );
  });

  it("ends on the last page", async () => {
    mockScan.mockResolvedValue(scanned.slice(0, 3));
    mockReviewRows.mockResolvedValue([row(1), row(2), row(3)]);
    const page = await readProductReviewsAfter(
      "dp_1",
      `${Date.now()}~01a25518-8500-7000-8000-000000000000`,
    );
    expect(page.nextCursor).toBeNull();
  });
});

describe("the product page's rating", () => {
  const review = (i: number) => ({
    id: `rv_${i}`,
    rating: 5,
    body: null,
    revisionNo: 1,
    createdAt: new Date(Date.UTC(2026, 10, i)),
    replyBody: null,
    repliedAt: null,
    replyRemovedAt: null,
    reportedAt: null,
    buyer: { name: "Priya Sharma", erasedAt: null },
  });

  it.each([
    [4, null],
    [5, { average: 5, count: 5 }],
  ])(
    "with %i buyers' reviews lists them all and publishes %j",
    async (count, rating) => {
      mockAggregate.mockResolvedValue({
        _avg: { rating: 5 },
        _count: { _all: count },
      });
      mockReviewRows.mockResolvedValue(
        Array.from({ length: count }, (_, i) => review(i + 1)),
      );
      const view = await readProductReviews("dp_1");
      expect(view.rating).toEqual(rating);
      expect(view.reviewCount).toBe(count);
      expect(view.reviews).toHaveLength(count);
    },
  );
});
