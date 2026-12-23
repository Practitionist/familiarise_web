/**
 * @vitest-environment node
 */

/**
 * The marketplace listing is cached for 300 seconds, so its struck-through
 * price is decided when the cached cards are read, with the clock of that
 * read: one cached result shows the earlier price just before the 30-day
 * deadline and drops it just after, and the price history never leaves the reader.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const mockFindMany = vi.hoisted(() => vi.fn());
const cachedRuns = vi.hoisted(() => ({ count: 0 }));

vi.mock("server-only", () => ({}));
vi.mock("react", async () => ({
  ...(await vi.importActual<typeof import("react")>("react")),
  cache: <T>(fn: T) => fn,
}));
// One stored result, kept as JSON as the data cache keeps it.
vi.mock("next/cache", () => ({
  unstable_cache:
    <A extends unknown[], R>(fn: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      const key = JSON.stringify(args);
      mockStore[key] ??= JSON.stringify(await fn(...args));
      cachedRuns.count += 1;
      return JSON.parse(mockStore[key]) as R;
    },
}));
const mockStore: Record<string, string> = vi.hoisted(() => ({}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    digitalProduct: {
      findMany: (...a: unknown[]) => mockFindMany(...a),
      count: async () => 1,
    },
    digitalProductReview: { groupBy: async () => [] },
  },
}));

import { listPublicDigitalProducts } from "../../lib/data/digital-products-public";
import { parseProductsQuery } from "../../lib/explore/products-query";

const DAY = 86_400_000;
const cutAt = Date.parse("2026-11-05T00:00:00Z");
const deadline = cutAt + 30 * DAY;

beforeEach(() => {
  // Published at ₹800 on 1 October, cut to ₹500 on 5 November.
  mockFindMany.mockResolvedValue([
    {
      id: "dp_1",
      slug: "guide-1",
      title: "Guide",
      subtitle: null,
      category: "DOCUMENT",
      pricePaise: 50_000,
      coverImagePath: null,
      _count: { assets: 1 },
      publishedAt: new Date("2026-10-01T00:00:00Z"),
      priceChanges: [
        { pricePaise: 50_000, effectiveFrom: new Date(cutAt) },
        {
          pricePaise: 80_000,
          effectiveFrom: new Date("2026-10-01T00:00:00Z"),
        },
      ],
      expertProfile: { id: "cp_1", user: { name: "Asha", image: null } },
      organization: null,
    },
  ]);
});
afterEach(() => vi.useRealTimers());

it("applies the 30-day deadline when the cached cards are read, not when they were stored", async () => {
  const query = parseProductsQuery({});
  vi.useFakeTimers({ now: deadline - 60_000 });
  const before = await listPublicDigitalProducts(query);
  expect(before.items[0].struckPricePaise).toBe(80_000);
  expect(before.items[0].struckUntil).toBe(new Date(deadline).toISOString());

  vi.setSystemTime(deadline + 60_000);
  const after = await listPublicDigitalProducts(query);
  expect(after.items[0].struckPricePaise).toBeNull();
  expect(after.items[0].struckUntil).toBeNull();

  // Both reads came from the one stored result.
  expect(mockFindMany).toHaveBeenCalledTimes(1);
  expect(cachedRuns.count).toBe(2);
  expect(Object.keys(after.items[0]).sort()).toEqual(
    [
      "category",
      "coverImagePath",
      "creator",
      "fileCount",
      "id",
      "pricePaise",
      "rating",
      "slug",
      "struckPricePaise",
      "struckUntil",
      "subtitle",
      "title",
    ].sort(),
  );
});
