/**
 * @jest-environment node
 */

/**
 * The product page and its metadata resolve the product through one viewer
 * lookup: an entitled buyer of an archived product gets its real title, and
 * anyone else hits notFound() before the page reads anything further.
 */
const mockViewer = {
  id: null as string | null,
  consultantProfileId: null as string | null,
};
const mockOnSale = jest.fn(async (): Promise<unknown> => null);
const mockReadReview = jest.fn(async (): Promise<unknown> => null);
const mockLookup = jest.fn();
const mockQuote = jest.fn();
const mockEntitlement = jest.fn();

jest.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
}));
jest.mock("../../lib/prisma", () => ({ __esModule: true, default: {} }));
jest.mock("../../lib/auth-server", () => {
  const viewerSession = async () =>
    mockViewer.id
      ? {
          user: {
            id: mockViewer.id,
            consultantProfileId: mockViewer.consultantProfileId,
          },
        }
      : null;
  return { getSession: viewerSession, getOptionalSession: viewerSession };
});
jest.mock("../../lib/data/digital-products-public", () => ({
  getDigitalProductForViewer: (...a: unknown[]) => mockLookup(...a),
  getPublicDigitalProductBySlug: () => mockOnSale(),
}));
jest.mock("../../lib/payments/pricing/digital-product-price", () => ({
  quoteDigitalProductForBuyer: (...a: unknown[]) => mockQuote(...a),
}));
jest.mock("../../lib/payments/digital-product-entitlement", () => ({
  findDigitalProductEntitlement: (...a: unknown[]) => mockEntitlement(...a),
  findDigitalProductRefund: async (_db: unknown, _p: string, buyer: string) =>
    buyer === "refunded_1"
      ? { refundedAt: new Date("2026-11-02T09:00:00Z") }
      : null,
}));
jest.mock("../../lib/data/digital-product-reviews", () => ({
  readProductReviews: async () => ({
    rating: null,
    reviews: [
      { id: "rv_new", seller: { reported: false, replyRemoved: false } },
    ],
    nextCursor: "1~rv_new",
  }),
  readProductReview: (...a: unknown[]) => mockReadReview(...(a as [])),
  countSellerProductSales: async () => 0,
}));
jest.mock("../../lib/digital-products/reviews", () => ({
  readOwnReviewState: async () => ({ review: null, canReview: false }),
}));
jest.mock("../../app/explore/products/[slug]/ProductPurchasePanel", () => ({
  ProductPurchasePanel: function ProductPurchasePanel() {
    return null;
  },
}));
jest.mock("../../components/digital-products/reviews/ProductReviews", () => ({
  ProductReviews: function ProductReviews() {
    return null;
  },
}));
jest.mock("../../components/digital-products/ReportProductButton", () => ({
  ReportProductButton: () => null,
}));

import type { ReactElement, ReactNode } from "react";
import DigitalProductPage, {
  generateMetadata,
} from "../../app/explore/products/[slug]/page";

/** The props of the first element rendered by the named component. */
function propsOf(
  node: ReactNode,
  name: string,
): Record<string, unknown> | null {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = propsOf(child as ReactNode, name);
      if (found) return found;
    }
    return null;
  }
  const el = node as ReactElement<{ children?: ReactNode }>;
  if (typeof el.type === "function" && el.type.name === name) {
    return el.props as Record<string, unknown>;
  }
  return propsOf(el.props?.children, name);
}

const archived = {
  id: "dp_1",
  pricePaise: 0,
  coverImagePath: null,
  category: "DOCUMENT",
  fileCount: 1,
  files: [],
  sections: [],
  slug: "workbook-1a2b",
  title: "Workbook",
  subtitle: "Sub",
  description: "d",
  creator: {
    kind: "expert",
    consultantProfileId: "cp_owner",
    organizationId: null,
    name: "Hannah",
    image: null,
    headline: null,
    href: "/explore/experts/cp_owner",
  },
};
const params = Promise.resolve({ slug: archived.slug });

beforeEach(() => {
  mockLookup.mockImplementation(async (_slug: string, viewerId: string) =>
    viewerId === "stranger" ? null : archived,
  );
});

it("titles an archived product for its buyer and hides it from everyone else", async () => {
  mockViewer.id = "buyer_1";
  await expect(generateMetadata({ params })).resolves.toMatchObject({
    title: "Workbook by Hannah — Familiarise",
  });
  expect(mockLookup).toHaveBeenCalledWith(archived.slug, "buyer_1");

  mockViewer.id = "stranger";
  await expect(generateMetadata({ params })).resolves.toEqual({
    title: "Product not found",
    robots: { index: false },
  });
  // notFound() fires before any per-viewer read or render.
  await expect(DigitalProductPage({ params })).rejects.toThrow(
    "NEXT_NOT_FOUND",
  );
  expect(mockEntitlement).not.toHaveBeenCalled();
  expect(mockQuote).not.toHaveBeenCalled();
});

it("tells a refunded buyer about the refund and still offers the product", async () => {
  mockViewer.id = "refunded_1";
  mockEntitlement.mockResolvedValue(null);
  const page = await DigitalProductPage({ params });
  expect(propsOf(page, "ProductPurchasePanel")).toMatchObject({
    viewer: { kind: "buyer", refundedAt: "2026-11-02T09:00:00.000Z" },
  });
});

it("quotes the struck earlier price for a buyer as the current one is quoted, and shows none to the owner", async () => {
  // ₹500 now, cut from ₹800; the quote adds 18% GST.
  mockLookup.mockResolvedValue({
    ...archived,
    pricePaise: 50_000,
    struckPricePaise: 80_000,
    struckUntil: "2026-12-05T00:00:00.000Z",
  });
  mockQuote.mockImplementation(
    async ({ pricePaise }: { pricePaise: number }) => ({
      basePaise: pricePaise,
      taxPaise: (pricePaise * 18) / 100,
      totalPaise: (pricePaise * 118) / 100,
    }),
  );
  mockEntitlement.mockResolvedValue(null);
  mockViewer.id = "buyer_2";
  const page = await DigitalProductPage({ params });
  expect(propsOf(page, "ProductPurchasePanel")).toMatchObject({
    quote: { totalPaise: 59_000 },
    earlierTotalPaise: 94_400,
    earlierUntil: "2026-12-05T00:00:00.000Z",
  });
  expect(mockQuote).toHaveBeenCalledWith({
    pricePaise: 80_000,
    buyerId: "buyer_2",
  });

  mockQuote.mockClear();
  mockViewer.consultantProfileId = "cp_owner";
  const own = await DigitalProductPage({ params });
  expect(propsOf(own, "ProductPurchasePanel")).toMatchObject({
    viewer: { kind: "owner" },
    earlierTotalPaise: null,
    earlierUntil: null,
  });
  expect(mockQuote).toHaveBeenCalledTimes(1);
  mockViewer.consultantProfileId = null;
});

it("opens an archived product to its own seller with an off-sale panel", async () => {
  mockViewer.id = "owner_user";
  mockViewer.consultantProfileId = "cp_owner";
  mockOnSale.mockResolvedValueOnce(null);
  try {
    const page = await DigitalProductPage({ params });
    expect(propsOf(page, "ProductPurchasePanel")).toMatchObject({
      viewer: { kind: "owner", onSale: false },
    });
  } finally {
    mockViewer.consultantProfileId = null;
  }
});

describe("?review= pins a review the first page does not hold", () => {
  const pinned = {
    id: "rv_old",
    seller: { reported: false, replyRemoved: false },
  };
  const idsFor = async (review: unknown) => {
    mockViewer.id = "buyer_1";
    mockEntitlement.mockResolvedValue(null);
    const page = await DigitalProductPage({
      params,
      searchParams: Promise.resolve({ review } as Record<string, string>),
    });
    const view = propsOf(page, "ProductReviews")?.view as {
      reviews: { id: string }[];
    };
    return view.reviews.map((r) => r.id);
  };

  beforeEach(() => mockReadReview.mockReset());

  it("puts a live older review of this product first", async () => {
    mockReadReview.mockResolvedValue(pinned);
    await expect(idsFor("rv_old")).resolves.toEqual(["rv_old", "rv_new"]);
    expect(mockReadReview).toHaveBeenCalledWith("dp_1", "rv_old");
  });

  it("changes nothing for a removed, foreign or already listed review", async () => {
    mockReadReview.mockResolvedValue(null);
    await expect(idsFor("rv_gone")).resolves.toEqual(["rv_new"]);
    mockReadReview.mockResolvedValue({ ...pinned, id: "rv_new" });
    await expect(idsFor("rv_new")).resolves.toEqual(["rv_new"]);
  });

  it("does not read a malformed id", async () => {
    await expect(idsFor(["a", "b"])).resolves.toEqual(["rv_new"]);
    await expect(idsFor("x".repeat(500))).resolves.toEqual(["rv_new"]);
    expect(mockReadReview).not.toHaveBeenCalled();
  });
});
