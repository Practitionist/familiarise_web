/**
 * @vitest-environment node
 */

// Invariant: a Data Cache entry written by a deploy that stored the plan price
// as `price` is never read by code that reads `pricePaise`.

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
const mockStore = vi.hoisted(() => new Map<string, unknown>());
const mockTags = vi.hoisted(() => new Map<string, string[]>());
const cacheKey = vi.hoisted(
  () => (keyParts: string[], args: unknown[]) =>
    JSON.stringify([keyParts, args]),
);

// Models the persisted Data Cache: the function body is unchanged across the
// rename (the select lives in a shared constant), so only keyParts and args
// tell an old entry from a new one.
vi.mock("next/cache", () => ({
  unstable_cache:
    <A extends unknown[], R>(
      fn: (...args: A) => Promise<R>,
      keyParts: string[],
      options: { tags: string[] },
    ) =>
    async (...args: A): Promise<R> => {
      mockTags.set(keyParts[0], options.tags);
      const key = cacheKey(keyParts, args);
      if (mockStore.has(key)) return mockStore.get(key) as R;
      const value = await fn(...args);
      mockStore.set(key, value);
      return value;
    },
}));
vi.mock("@/lib/supabase", () => ({
  fetchImagesFromSupabaseStorage: async () => [],
}));
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    expertProfile: {
      findMany: vi.fn().mockResolvedValue([]),
      count: vi.fn().mockResolvedValue(0),
    },
    classPlan: { findMany: vi.fn().mockResolvedValue([]) },
    webinarPlan: { findMany: vi.fn().mockResolvedValue([]) },
    appointmentOccurrence: { findMany: vi.fn().mockResolvedValue([]) },
  },
}));

import prisma from "@/lib/prisma";
import { getHomeExperts } from "@/lib/data/home";
import {
  getCuratedExperts,
  getDefaultConsultantsPage,
  getTopExpertsInDomain,
} from "@/lib/data/explore-experts";
import { getCuratedPrograms } from "@/lib/data/explore-programs";

const db = prisma as unknown as Record<string, Record<string, Mock>>;
const OLD_SHAPE = [{ id: "stale", subscriptionPlans: [{ price: 50000 }] }];

const cases: {
  name: string;
  oldKey: string;
  args: unknown[];
  read: () => Promise<unknown>;
  reader: () => Mock;
}[] = [
  {
    name: "curated experts",
    oldKey: "curated-experts",
    args: ["rating", 8, null],
    read: () => getCuratedExperts("rating", 8, null),
    reader: () => db.expertProfile.findMany,
  },
  {
    name: "top experts in a domain",
    oldKey: "top-experts-in-domain",
    args: ["d1", 12],
    read: () => getTopExpertsInDomain("d1", 12),
    reader: () => db.expertProfile.findMany,
  },
  {
    name: "default consultants page",
    oldKey: "default-consultants-page",
    args: ["rating", 12, null],
    read: () => getDefaultConsultantsPage("rating", 12, null),
    reader: () => db.expertProfile.findMany,
  },
  {
    name: "home experts",
    oldKey: "home-experts",
    args: [],
    read: () => getHomeExperts(),
    reader: () => db.expertProfile.findMany,
  },
  {
    name: "newest programs",
    oldKey: "curated-programs-newest",
    args: ["class", "newest", 8],
    read: () => getCuratedPrograms("class", "newest", 8),
    reader: () => db.classPlan.findMany,
  },
];

describe("Data Cache keys after the plan price rename", () => {
  beforeEach(() => {
    mockStore.clear();
    vi.clearAllMocks();
  });

  it.each(cases)(
    "$name never serves an entry written under the old key",
    async ({ oldKey, args, read, reader }) => {
      mockStore.set(cacheKey([oldKey], args), OLD_SHAPE);

      const result = await read();

      expect(result).not.toBe(OLD_SHAPE);
      expect(reader()).toHaveBeenCalled();
    },
  );

  it.each(cases.filter((c) => c.reader() === db.expertProfile.findMany))(
    "$name never serves an entry written before the plan relation became mentorshipPlans",
    async ({ oldKey, args, read, reader }) => {
      mockStore.set(cacheKey([oldKey, "v2"], args), OLD_SHAPE);

      const result = await read();

      expect(result).not.toBe(OLD_SHAPE);
      expect(reader()).toHaveBeenCalled();
    },
  );

  it("trending programs never serve an entry written under the old key", async () => {
    mockStore.set(
      cacheKey(["curated-programs"], ["class", "trending", 8]),
      OLD_SHAPE,
    );

    expect(await getCuratedPrograms("class", "trending", 8)).not.toBe(
      OLD_SHAPE,
    );
  });
});

describe("Data Cache keys after the single review score", () => {
  beforeEach(() => {
    mockStore.clear();
    vi.clearAllMocks();
  });

  it.each([
    [
      "curated experts",
      "curated-experts",
      "v3",
      ["rating", 8, null],
      () => getCuratedExperts("rating", 8, null),
    ],
    [
      "top experts in a domain",
      "top-experts-in-domain",
      "v3",
      ["d1", 12],
      () => getTopExpertsInDomain("d1", 12),
    ],
    [
      "default consultants page",
      "default-consultants-page",
      "v3",
      ["rating", 12, null],
      () => getDefaultConsultantsPage("rating", 12, null),
    ],
    ["home experts", "home-experts", "v3", [], () => getHomeExperts()],
    [
      "newest programs",
      "curated-programs-newest",
      "v2",
      ["class", "newest", 8],
      () => getCuratedPrograms("class", "newest", 8),
    ],
    [
      "trending programs",
      "curated-programs",
      "v2",
      ["class", "trending", 8],
      () => getCuratedPrograms("class", "trending", 8),
    ],
  ] as const)(
    "%s never serves an entry written before the score fields changed",
    async (_name, key, version, args, read) => {
      mockStore.set(cacheKey([key, version], [...args]), OLD_SHAPE);
      expect(await read()).not.toBe(OLD_SHAPE);
    },
  );
});

it.each(cases.filter((c) => c.reader() === db.expertProfile.findMany))(
  "$name never serves an entry whose star sample held organisation-only reviews",
  async ({ oldKey, args, read }) => {
    mockStore.clear();
    mockStore.set(cacheKey([oldKey, "v4"], args), OLD_SHAPE);
    expect(await read()).not.toBe(OLD_SHAPE);
    // The sample depends on plan visibility, so a plan write's `reviews` purge clears the entry.
    expect(mockTags.get(oldKey)).toEqual(
      expect.arrayContaining(["experts", "reviews"]),
    );
  },
);
