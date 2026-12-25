/**
 * @vitest-environment node
 */

/**
 * The product page's read answers only the expert who owns the product, and its
 * Sales figure is what succeeded purchases paid less any money refunded on them.
 */
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    digitalProduct: { findFirst: vi.fn(), findMany: vi.fn() },
    digitalProductPurchase: { aggregate: vi.fn() },
    digitalProductDownload: { count: vi.fn() },
    refund: { aggregate: vi.fn() },
  },
}));
vi.mock("../../lib/data/digital-product-reviews", () => ({
  readProductReviews: vi.fn(async () => ({
    rating: null,
    reviewCount: 0,
    reviews: [],
    nextCursor: null,
  })),
}));
vi.mock("../../lib/digital-products/lineage", () => ({
  lineageDisplayNames: vi.fn(
    async () => (a: { originalName: string }) => a.originalName,
  ),
}));

import prisma from "../../lib/prisma";
import { readOwnerProduct } from "../../lib/data/expert-products";

const db = prisma as unknown as {
  digitalProduct: { findFirst: Mock };
  digitalProductPurchase: { aggregate: Mock };
  digitalProductDownload: { count: Mock };
  refund: { aggregate: Mock };
};

const ID = "0190a000-0000-7000-8000-000000000001";
const product = {
  id: ID,
  title: "Kit",
  slug: "kit",
  subtitle: null,
  description: "Text",
  category: "TEMPLATE",
  pricePaise: 49_900,
  status: "PUBLISHED",
  coverImagePath: null,
  takenDownAt: null,
  takedownReason: null,
  assets: [],
};

beforeEach(() => {
  vi.clearAllMocks();
  db.digitalProduct.findFirst.mockResolvedValue(product);
  db.digitalProductPurchase.aggregate.mockResolvedValue({
    _count: { _all: 12 },
    _sum: { amountPaise: BigInt(598_800) },
  });
  db.refund.aggregate.mockResolvedValue({
    _sum: { amountPaise: BigInt(10_000) },
  });
  db.digitalProductDownload.count.mockResolvedValue(19);
});

describe("readOwnerProduct", () => {
  it("looks the product up by id and owner, so anyone else's answers null and reads nothing more", async () => {
    db.digitalProduct.findFirst.mockResolvedValue(null);
    expect(await readOwnerProduct(ID, "cp-1")).toBeNull();
    expect(db.digitalProduct.findFirst.mock.calls[0]![0]).toMatchObject({
      where: { id: ID, expertProfileId: "cp-1" },
    });
    expect(db.digitalProductPurchase.aggregate).not.toHaveBeenCalled();
    expect(db.refund.aggregate).not.toHaveBeenCalled();
  });

  it("answers null for a malformed id without a query", async () => {
    expect(await readOwnerProduct("nope", "cp-1")).toBeNull();
    expect(db.digitalProduct.findFirst).not.toHaveBeenCalled();
  });

  it("counts succeeded purchases only, takes money refunded on them off Sales, and counts file downloads", async () => {
    const view = await readOwnerProduct(ID, "cp-1");
    expect(view?.numbers).toEqual({
      buyers: 12,
      salesPaise: 588_800,
      downloads: 19,
    });
    expect(db.digitalProductPurchase.aggregate.mock.calls[0]![0].where).toEqual(
      { productId: ID, status: "SUCCEEDED" },
    );
    expect(db.refund.aggregate.mock.calls[0]![0].where).toEqual({
      status: "SUCCEEDED",
      payment: {
        digitalProductPurchase: {
          is: { productId: ID, status: "SUCCEEDED" },
        },
      },
    });
    expect(db.digitalProductDownload.count.mock.calls[0]![0].where).toEqual({
      isStreamed: false,
      purchase: { productId: ID },
    });
  });

  it("reads zero when nothing was sold", async () => {
    db.digitalProductPurchase.aggregate.mockResolvedValue({
      _count: { _all: 0 },
      _sum: { amountPaise: null },
    });
    db.refund.aggregate.mockResolvedValue({ _sum: { amountPaise: null } });
    expect((await readOwnerProduct(ID, "cp-1"))?.numbers.salesPaise).toBe(0);
  });
});
