/**
 * @jest-environment node
 */

/**
 * What every reader of a product review returns: the reviewer's display name,
 * the cards' rating from one grouped read over the page's products, the
 * library's own review and permission from its select, and the seller line.
 */
jest.mock("server-only", () => ({}));
jest.mock("react", () => ({
  ...jest.requireActual("react"),
  cache: <T>(fn: T) => fn,
}));
jest.mock("next/cache", () => ({
  unstable_cache: <T>(fn: T) => fn,
  revalidatePath: jest.fn(),
  revalidateTag: jest.fn(),
}));
jest.mock("../../lib/digital-products/buyer-files", () => ({
  readBuyerFiles: async () => new Map(),
}));

const mockGroupBy = jest.fn();
const mockPurchases = jest.fn();
const card = (id: string) => ({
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
  consultantProfile: {
    id: "cp_1",
    headline: null,
    user: { name: "Asha", image: null },
  },
  organization: null,
});
jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    digitalProduct: {
      findMany: async () => [card("dp_rated"), card("dp_new")],
      count: async () => 2,
    },
    digitalProductReview: { groupBy: (...a: unknown[]) => mockGroupBy(...a) },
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

beforeEach(() => {
  mockGroupBy.mockReset();
  mockGroupBy.mockResolvedValue([
    { productId: "dp_rated", _avg: { rating: 4.666 }, _count: { _all: 3 } },
  ]);
});

describe("reviewerDisplayName", () => {
  it.each([
    [{ name: "Priya Sharma", erasedAt: null }, "Priya S."],
    [{ name: "  Priya  Rani sharma ", erasedAt: null }, "Priya S."],
    [{ name: "Priya", erasedAt: null }, "Priya"],
    [{ name: "", erasedAt: null }, "Buyer"],
    [{ name: "Erased User 1a2b3c", erasedAt: new Date() }, "Deleted user"],
  ])("shows %p as %p", (author, shown) => {
    expect(reviewerDisplayName(author)).toBe(shown);
  });
});

describe("the cards' rating", () => {
  it("comes from one grouped read over the listed products; an unrated product carries null", async () => {
    const page = await listPublicDigitalProducts(parseProductsQuery({}));
    expect(mockGroupBy).toHaveBeenCalledTimes(1);
    expect(mockGroupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        by: ["productId"],
        where: { productId: { in: ["dp_rated", "dp_new"] }, removedAt: null },
      }),
    );
    expect(page.items.map((i) => [i.id, i.rating])).toEqual([
      ["dp_rated", { average: 4.7, count: 3 }],
      ["dp_new", null],
    ]);
  });

  it("is on the expert profile's and the organisation page's cards too", async () => {
    const cards = await getConsultantDigitalProducts("cp_1");
    expect(mockGroupBy).toHaveBeenCalledTimes(1);
    expect(cards.find((c) => c.id === "dp_rated")?.rating).toEqual({
      average: 4.7,
      count: 3,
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
      consultantProfile: { user: { name: "Asha" } },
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
