/**
 * @vitest-environment node
 */

// Invariant: the landing stats, the explore metadata and the expert page keep
// one read in flight on a one-connection pool, with unchanged results.

import { afterAll, beforeEach, expect, it, vi, type Mock } from "vitest";
vi.mock("next/cache", () => ({
  unstable_cache: <F>(fn: F) => fn,
}));
vi.mock("@/lib/supabase", () => ({
  fetchImagesFromSupabaseStorage: async () => [],
}));
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    expertProfile: { count: vi.fn(), findMany: vi.fn() },
    appointmentOccurrence: { count: vi.fn() },
    expertiseDomain: { findMany: vi.fn() },
    workExperience: { findMany: vi.fn() },
  },
}));
vi.mock("@/lib/data/consultant-detail", () => ({
  getConsultantDetail: vi.fn(),
  getConsultantReviews: vi.fn(),
  getConsultantReviewSummary: vi.fn(),
}));
vi.mock("@/lib/data/digital-products-public", () => ({
  getConsultantDigitalProducts: vi.fn(),
}));
vi.mock("@/lib/seo/expert-profile", () => ({
  expertProfileJsonLd: () => ({}),
  expertProfileMetadata: () => ({}),
}));
vi.mock("@/app/explore/experts/[consultantId]/ExpertProfileClient", () => ({
  ExpertProfileClient: () => null,
}));
vi.mock(
  "@/app/explore/experts/[consultantId]/components/ConsultantSkeletonLoader",
  () => ({ ConsultantSkeletonLoader: () => null }),
);

import prisma from "@/lib/prisma";
import * as detail from "@/lib/data/consultant-detail";
import * as products from "@/lib/data/digital-products-public";
import { getHomeStats } from "@/lib/data/home";
import { fetchExpertsMetadata } from "@/lib/data/explore-experts";
import ExpertProfile from "@/app/explore/experts/[consultantId]/page";

const db = prisma as unknown as Record<string, Record<string, Mock>>;
const loaders = [
  detail.getConsultantDetail,
  detail.getConsultantReviews,
  detail.getConsultantReviewSummary,
  products.getConsultantDigitalProducts,
] as unknown as Mock[];

let inFlight = 0;
let peak = 0;
/** Every mocked read takes a tick and records how many overlap. */
function slow<A, R>(fn: (args: A) => R) {
  return async (args: A) => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 5));
    inFlight -= 1;
    return fn(args);
  };
}

type Args = { where?: { isIndependent?: boolean }; select?: object };
const DOMAINS = [
  {
    id: "d1",
    name: "Tech",
    subDomains: [{ id: "s1", name: "Web", domainId: "d1" }],
    tags: [{ id: "t1", name: "React", domainId: "d1" }],
    _count: { expertProfiles: 3 },
  },
];

const ORIGINAL_POOL = process.env.PG_POOL_MAX;
beforeEach(() => {
  inFlight = 0;
  peak = 0;
  process.env.PG_POOL_MAX = "1";
  db.expertProfile.count.mockImplementation(
    slow(({ where }: Args) =>
      where?.isIndependent === undefined ? 5 : where.isIndependent ? 3 : 2,
    ),
  );
  db.expertProfile.findMany.mockImplementation(
    slow(({ select }: Args) =>
      select && "languages" in select
        ? [{ languages: ["Hindi", "English"] }, { languages: ["English"] }]
        : [{ publishedRating: 4.5, ratedReviewerCount: 2 }],
    ),
  );
  db.appointmentOccurrence.count.mockImplementation(slow(() => 7));
  db.expertiseDomain.findMany.mockImplementation(slow(() => DOMAINS));
  db.workExperience.findMany.mockImplementation(
    slow(() => [{ company: "Acme" }]),
  );
  for (const loader of loaders) loader.mockImplementation(slow(() => []));
  loaders[0].mockImplementation(
    slow(() => ({ id: "0190a000-0000-7000-8000-000000000001", user: {} })),
  );
});
afterAll(() => {
  process.env.PG_POOL_MAX = ORIGINAL_POOL;
});

it("landing stats: one read in flight, two counts and two list reads", async () => {
  const stats = await getHomeStats();
  expect(peak).toBe(1);
  expect(db.expertProfile.count).toHaveBeenCalledTimes(1);
  expect(db.appointmentOccurrence.count).toHaveBeenCalledTimes(1);
  expect(db.expertProfile.findMany).toHaveBeenCalledTimes(1);
  expect(db.expertiseDomain.findMany).toHaveBeenCalledTimes(1);
  expect(stats).toEqual({
    totalConsultants: 5,
    averageRating: 4.5,
    publishedReviewCount: 2,
    completedSessions: 7,
    consultantsByDomain: { tech: 3 },
  });
});

it("explore metadata: one read in flight, four counts and four list reads", async () => {
  const metadata = await fetchExpertsMetadata();
  expect(peak).toBe(1);
  expect(db.expertProfile.count).toHaveBeenCalledTimes(3);
  expect(db.appointmentOccurrence.count).toHaveBeenCalledTimes(1);
  expect(db.expertProfile.findMany).toHaveBeenCalledTimes(2);
  expect(db.expertiseDomain.findMany).toHaveBeenCalledTimes(1);
  expect(db.workExperience.findMany).toHaveBeenCalledTimes(1);
  expect(metadata).toEqual({
    domains: [{ id: "d1", name: "Tech" }],
    subdomains: [{ id: "s1", name: "Web", domainId: "d1" }],
    tags: [{ id: "t1", name: "React", domainId: "d1" }],
    consultantMetadata: {
      totalConsultants: 5,
      affiliationCounts: { all: 5, independent: 3, agency: 2 },
      consultantsByDomain: [{ id: "d1", name: "Tech", consultantCount: 3 }],
      averageRating: 4.5,
      publishedReviewCount: 2,
      completedSessions: 7,
    },
    availableLanguages: ["English", "Hindi"],
    availableCompanies: ["Acme"],
  });
});

it("expert page: its four loaders run one at a time", async () => {
  await ExpertProfile({
    params: Promise.resolve({
      consultantId: "0190a000-0000-7000-8000-000000000001",
    }),
  });
  expect(peak).toBe(1);
  for (const loader of loaders)
    expect(loader).toHaveBeenCalledWith("0190a000-0000-7000-8000-000000000001");
});
