/** @vitest-environment node */

// The back-office Products loaders: URL filters map to the `where`, pages are
// bounded, counts read only succeeded sales and open reports, and no object key
// reaches the output.

import { beforeEach, describe, expect, it, vi } from "vitest";
const mockFindMany = vi.hoisted(() => vi.fn());
const mockFindUnique = vi.hoisted(() => vi.fn());
const mockCount = vi.hoisted(() => vi.fn());
const mockAssetFindMany = vi.hoisted(() => vi.fn());
const mockReviewFindMany = vi.hoisted(() => vi.fn());
const mockGroupBy = vi.hoisted(() => vi.fn());
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    digitalProduct: {
      findMany: (...args: unknown[]) => mockFindMany(...args),
      findUnique: (...args: unknown[]) => mockFindUnique(...args),
      count: (...args: unknown[]) => mockCount(...args),
    },
    digitalProductAsset: {
      findMany: (...args: unknown[]) => mockAssetFindMany(...args),
    },
    digitalProductReview: {
      findMany: (...args: unknown[]) => mockReviewFindMany(...args),
    },
    digitalProductReport: {
      groupBy: (...args: unknown[]) => mockGroupBy(...args),
    },
  },
}));

import {
  PRODUCT_DETAIL_LIMIT,
  PRODUCTS_PAGE_SIZE,
  productFiltersSchema,
  productIdSchema,
  productsWhere,
  readProductDetail,
  readProducts,
} from "@/lib/backoffice/products-read";
import { OPEN_PRODUCT_REPORT_WHERE } from "@/lib/backoffice/queue-predicates";

const owner = { id: "u-asha", name: "Asha", email: "asha@example.com" };
const summary = (over: Record<string, unknown> = {}) => ({
  id: "dp-1",
  title: "Interview kit",
  category: "VIDEO",
  pricePaise: 49_900,
  status: "PUBLISHED",
  takenDownAt: null,
  expertProfile: { user: owner },
  organization: { name: "Academy" },
  assets: [
    { sizeBytes: 1000, durationSeconds: 600 },
    { sizeBytes: 3000, durationSeconds: null },
  ],
  _count: { purchases: 7, reports: 2 },
  ...over,
});

describe("productFiltersSchema", () => {
  it("reads each known filter and drops an unknown value", () => {
    expect(
      productFiltersSchema.parse({
        q: "  kit  ",
        view: "takenDown",
        status: "ARCHIVED",
        category: "VIDEO",
      }),
    ).toEqual({
      q: "kit",
      view: "takenDown",
      status: "ARCHIVED",
      category: "VIDEO",
    });
    expect(
      productFiltersSchema.parse({ status: "all", category: "BOOK", q: " " }),
    ).toMatchObject({ q: undefined, status: undefined, category: undefined });
  });

  it("opens on the products with an open report when no view, or an unknown one, is named", () => {
    expect(productFiltersSchema.parse({}).view).toBe("reported");
    expect(productFiltersSchema.parse({ view: "everything" }).view).toBe(
      "reported",
    );
    expect(productFiltersSchema.parse({ view: "all" }).view).toBe("all");
  });
});

describe("productsWhere", () => {
  const filters = (over: Record<string, string> = {}) =>
    productFiltersSchema.parse({ view: "all", ...over });

  it("is empty for all products and ANDs each filter it is given", () => {
    expect(productsWhere(filters())).toEqual({});
    expect(
      productsWhere(
        filters({
          view: "takenDown",
          status: "PUBLISHED",
          category: "DOCUMENT",
        }),
      ),
    ).toEqual({
      AND: [
        { status: "PUBLISHED" },
        { category: "DOCUMENT" },
        { takenDownAt: { not: null } },
      ],
    });
    expect(productsWhere(filters({ view: "reviewReported" }))).toEqual({
      AND: [
        {
          reviews: {
            some: { reportedAt: { not: null }, reportResolvedAt: null },
          },
        },
      ],
    });
  });

  it("the default view is the open-report set the Moderation badge counts", () => {
    expect(productsWhere(productFiltersSchema.parse({}))).toEqual({
      AND: [{ reports: { some: OPEN_PRODUCT_REPORT_WHERE } }],
    });
  });

  it("searches the title, the owner's name and the organisation's name, and an id only when the text is one", () => {
    const contains = { contains: "kit", mode: "insensitive" };
    expect(productsWhere(filters({ q: "kit" }))).toEqual({
      AND: [
        {
          OR: [
            { title: contains },
            { expertProfile: { user: { name: contains } } },
            { organization: { name: contains } },
          ],
        },
      ],
    });
    const id = "0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
    const [{ OR }] = (
      productsWhere(filters({ q: id })) as { AND: { OR: unknown[] }[] }
    ).AND;
    expect(OR[0]).toEqual({ id });
  });
});

describe("readProducts", () => {
  it("reads one bounded page in a stable order, counting succeeded sales, open reports and current files only", async () => {
    mockCount.mockResolvedValue(51);
    mockFindMany.mockResolvedValue([summary()]);
    const filters = productFiltersSchema.parse({ view: "all" });
    const { rows, total } = await readProducts({ filters, page: 2 });

    expect(total).toBe(51);
    expect(mockGroupBy).not.toHaveBeenCalled();
    const args = mockFindMany.mock.calls[0][0];
    expect(args).toMatchObject({
      where: productsWhere(filters),
      orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
      skip: PRODUCTS_PAGE_SIZE,
      take: PRODUCTS_PAGE_SIZE,
      relationLoadStrategy: "join",
    });
    expect(args.select.assets).toMatchObject({
      where: { status: "VERIFIED" },
      take: 20,
    });
    expect(args.select.assets.select).not.toHaveProperty("storageKey");
    expect(args.select).not.toHaveProperty("coverImagePath");
    expect(args.select._count.select).toEqual({
      purchases: { where: { status: "SUCCEEDED" } },
      reports: { where: { resolvedAt: null } },
    });
    expect(rows).toEqual([
      {
        id: "dp-1",
        title: "Interview kit",
        owner,
        organizationName: "Academy",
        category: "VIDEO",
        pricePaise: 49_900,
        status: "PUBLISHED",
        takenDownAt: null,
        fileCount: 2,
        totalBytes: 4000,
        videoSeconds: 600,
        purchases: 7,
        openReports: 2,
        oldestOpenReportAt: null,
      },
    ]);
  });

  it("orders the reported view by each product's oldest open report, oldest first", async () => {
    const older = new Date("2026-11-01T00:00:00Z");
    const newer = new Date("2026-11-20T00:00:00Z");
    mockCount.mockResolvedValue(2);
    mockGroupBy.mockResolvedValue([
      { productId: "dp-old", _min: { createdAt: older } },
      { productId: "dp-new", _min: { createdAt: newer } },
    ]);
    // The rows come back in no particular order; the page keeps the queue's.
    mockFindMany.mockResolvedValue([
      summary({ id: "dp-new" }),
      summary({ id: "dp-old" }),
    ]);
    const filters = productFiltersSchema.parse({});
    const { rows, total } = await readProducts({ filters, page: 2 });

    expect(total).toBe(2);
    expect(mockGroupBy).toHaveBeenCalledWith({
      by: ["productId"],
      where: { resolvedAt: null, product: productsWhere(filters) },
      _min: { createdAt: true },
      orderBy: [{ _min: { createdAt: "asc" } }, { productId: "asc" }],
      skip: PRODUCTS_PAGE_SIZE,
      take: PRODUCTS_PAGE_SIZE,
    });
    expect(mockFindMany.mock.calls[0][0].where).toEqual({
      id: { in: ["dp-old", "dp-new"] },
    });
    expect(rows.map((r) => [r.id, r.oldestOpenReportAt])).toEqual([
      ["dp-old", older],
      ["dp-new", newer],
    ]);
  });

  it("gives a non-video product no running time", async () => {
    mockCount.mockResolvedValue(1);
    mockFindMany.mockResolvedValue([summary({ category: "DOCUMENT" })]);
    const { rows } = await readProducts({
      filters: productFiltersSchema.parse({ view: "all" }),
      page: 1,
    });
    expect(rows[0].videoSeconds).toBeNull();
  });
});

describe("readProductDetail", () => {
  beforeEach(() => {
    mockAssetFindMany.mockResolvedValue([]);
    mockReviewFindMany.mockResolvedValue([]);
  });

  it("is null for a product that does not exist", async () => {
    mockFindUnique.mockResolvedValue(null);
    expect(await readProductDetail("dp-missing")).toBeNull();
  });

  it("reads every file version and report, bounded, and sums only the current files", async () => {
    mockAssetFindMany.mockResolvedValue([
      { sizeBytes: 2048, durationSeconds: null },
    ]);
    const reporter = { id: "u-r", name: "Riya", email: "riya@example.com" };
    mockFindUnique.mockResolvedValue({
      ...summary({ category: "DOCUMENT" }),
      takedownReason: null,
      publishedAt: new Date("2026-11-01T00:00:00Z"),
      createdAt: new Date("2026-10-01T00:00:00Z"),
      assets: [
        {
          id: "a-2",
          originalName: "guide.pdf",
          mimeType: "application/pdf",
          sizeBytes: 2048,
          durationSeconds: null,
          version: 2,
          status: "VERIFIED",
          rejectReason: null,
          createdAt: new Date("2026-11-02T00:00:00Z"),
        },
        {
          id: "a-1",
          originalName: "guide.pdf",
          mimeType: "application/pdf",
          sizeBytes: 1024,
          durationSeconds: null,
          version: 1,
          status: "SUPERSEDED",
          rejectReason: null,
          createdAt: new Date("2026-10-02T00:00:00Z"),
        },
      ],
      reports: [
        {
          id: "r-1",
          reason: "Copied from my book",
          createdAt: new Date("2026-11-20T00:00:00Z"),
          resolvedAt: null,
          reporter,
        },
      ],
      reviews: [],
    });
    const detail = await readProductDetail("dp-1");

    const args = mockFindUnique.mock.calls[0][0];
    expect(args.where).toEqual({ id: "dp-1" });
    expect(args.select.assets.take).toBe(PRODUCT_DETAIL_LIMIT);
    expect(args.select.reports.take).toBe(PRODUCT_DETAIL_LIMIT);
    // Staff read the 100 newest reviews, removed ones and both reasons included.
    expect(args.select.reviews).toMatchObject({
      take: PRODUCT_DETAIL_LIMIT,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { reportReason: true, removalReason: true, removedAt: true },
    });
    expect(args.select.reviews).not.toHaveProperty("where");
    expect(args.select.assets.select).not.toHaveProperty("storageKey");
    expect(args.select.assets.select).not.toHaveProperty("sha256");
    expect(detail).toMatchObject({
      id: "dp-1",
      fileCount: 1,
      totalBytes: 2048,
      openReports: 2,
      files: [{ id: "a-2" }, { id: "a-1" }],
      reports: [{ id: "r-1", reporter }],
    });
    expect(JSON.stringify(detail)).not.toMatch(/products\/|https?:|storageKey/);
  });

  it("sums the current files from their own read, so a long version history cannot crowd one out", async () => {
    const version = (n: number) => ({
      id: `a-0-${n}`,
      originalName: "intro.mp4",
      mimeType: "video/mp4",
      sizeBytes: 10,
      durationSeconds: 60,
      version: n,
      status: n === PRODUCT_DETAIL_LIMIT ? "VERIFIED" : "SUPERSEDED",
      rejectReason: null,
      createdAt: new Date("2026-11-02T00:00:00Z"),
    });
    // The first file's 100 versions fill the history; the other two files' current rows fall past it.
    mockFindUnique.mockResolvedValue({
      ...summary(),
      takedownReason: null,
      publishedAt: null,
      createdAt: new Date("2026-10-01T00:00:00Z"),
      assets: Array.from({ length: PRODUCT_DETAIL_LIMIT }, (_, i) =>
        version(PRODUCT_DETAIL_LIMIT - i),
      ),
      reports: [],
      reviews: [],
    });
    mockAssetFindMany.mockResolvedValue([
      { sizeBytes: 10, durationSeconds: 60 },
      { sizeBytes: 500, durationSeconds: 1200 },
      { sizeBytes: 700, durationSeconds: 1800 },
    ]);

    const detail = await readProductDetail("dp-1");

    expect(mockAssetFindMany).toHaveBeenCalledTimes(1);
    const args = mockAssetFindMany.mock.calls[0][0];
    expect(args).toEqual({
      where: { productId: "dp-1", status: "VERIFIED" },
      select: { sizeBytes: true, durationSeconds: true },
      take: 20,
    });
    expect(detail).toMatchObject({
      fileCount: 3,
      totalBytes: 1210,
      videoSeconds: 3060,
    });
    expect(detail?.files).toHaveLength(PRODUCT_DETAIL_LIMIT);
  });
});

describe("readProductDetail's reviews", () => {
  it("lists every open report first, from its own read, then the newest others once each", async () => {
    mockAssetFindMany.mockResolvedValue([]);
    mockFindUnique.mockResolvedValue({
      ...summary(),
      takedownReason: null,
      publishedAt: null,
      createdAt: new Date("2026-10-01T00:00:00Z"),
      assets: [],
      reports: [],
      reviews: [{ id: "rv-new" }, { id: "rv-open-recent" }],
    });
    mockReviewFindMany.mockResolvedValue([
      { id: "rv-open-old" },
      { id: "rv-open-recent" },
    ]);
    const detail = await readProductDetail("dp-1");
    expect(mockReviewFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          productId: "dp-1",
          reportedAt: { not: null },
          reportResolvedAt: null,
        },
        orderBy: [{ reportedAt: "asc" }, { id: "asc" }],
        take: PRODUCT_DETAIL_LIMIT,
      }),
    );
    expect(detail?.reviews.map((r) => r.id)).toEqual([
      "rv-open-old",
      "rv-open-recent",
      "rv-new",
    ]);
  });
});

describe("productIdSchema", () => {
  it("takes an id and refuses anything that could not be one", () => {
    expect(productIdSchema.safeParse("cm123_abc-9").success).toBe(true);
    expect(productIdSchema.safeParse("../etc").success).toBe(false);
    expect(productIdSchema.safeParse("").success).toBe(false);
    expect(productIdSchema.safeParse("x".repeat(65)).success).toBe(false);
  });
});
