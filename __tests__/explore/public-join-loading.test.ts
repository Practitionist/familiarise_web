/**
 * @vitest-environment node
 */

/**
 * The explore and public readers load their relation trees in one statement,
 * and every list a consumer reads first, or truncates with `take`, is ordered.
 * Each case runs the real reader against a recording Prisma stub.
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { NextRequest } from "next/server";
import { calls, resetRecording, rows } from "../fixtures/recording-prisma";

vi.mock("next/cache", () => ({ unstable_cache: <F>(fn: F) => fn }));
vi.mock("react", async () => ({
  ...(await vi.importActual<typeof import("react")>("react")),
  cache: <T>(fn: T) => fn,
}));
vi.mock("@/lib/supabase", () => ({
  fetchImagesFromSupabaseStorage: vi.fn(),
}));
vi.mock("@/lib/auth-server", () => ({
  getSession: vi.fn(async () => null),
}));
vi.mock("@/lib/data/plan-viewable", () => ({
  canViewPlanById: vi.fn(async () => true),
}));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
// schemas/plans loads `bad-words` (ESM-only) through utils/contentValidation.
vi.mock(
  "../../utils/contentValidation",
  async () =>
    await vi.importActual<typeof import("../fixtures/content-validation-stub")>(
      "../fixtures/content-validation-stub",
    ),
);
vi.mock("@/lib/auth-helpers", () => ({
  requireApiAuth: vi.fn(),
  isPrivileged: vi.fn(),
  forbiddenResponse: vi.fn(),
}));
vi.mock(
  "@/lib/prisma",
  async () =>
    (
      await vi.importActual<typeof import("../fixtures/recording-prisma")>(
        "../fixtures/recording-prisma",
      )
    ).recordingPrismaModule,
);

import { GET as classList } from "@/app/api/plans/classes/route";
import { GET as webinarList } from "@/app/api/plans/webinars/route";
import { GET as consultationList } from "@/app/api/plans/consultations/route";
import { GET as mentorshipList } from "@/app/api/plans/mentorships/route";
import { GET as consultationDetail } from "@/app/api/plans/consultations/[consultationPlanId]/route";
import { GET as mentorshipDetail } from "@/app/api/plans/mentorships/[mentorshipPlanId]/route";
import {
  getExpertDetail,
  getExpertReviewSummary,
  getExpertReviews,
} from "@/lib/data/expert-detail";
import { GET as expertList } from "@/app/api/user/experts/route";
import { GET as expertProfile } from "@/app/api/user/experts/[id]/route";
import { getSession } from "@/lib/auth-server";
import {
  getCuratedExperts,
  getDefaultExpertsPage,
  getRecentReviews,
  getTopExpertsInDomain,
} from "@/lib/data/explore-experts";
import { PUBLIC_REVIEW_WHERE } from "@/lib/reviews-plan";
import {
  getFeaturedReviews,
  getHomeReviews,
  getHomeStats,
} from "@/lib/data/home";
import { fetchOrgBySlug } from "@/app/explore/enterprise/organisations/[orgSlug]/org-reader";
import { getTopicsWithCount } from "@/lib/data/explore-programs";
import {
  getExpertDigitalProducts,
  listProductTopics,
  listPublicDigitalProducts,
} from "@/lib/data/digital-products-public";
import { getOrganisationsPage } from "@/lib/data/explore-organisations";
import { DEFAULT_ORGANISATION_FILTERS } from "@/lib/explore/organisation-types";
import { parseProductsQuery } from "@/lib/explore/products-query";

const req = (path: string) => new NextRequest(`http://localhost${path}`);
const planParams = <K extends string>(key: K) => ({
  params: Promise.resolve({ [key]: "p1" } as Record<K, string>),
});
const productsQuery = parseProductsQuery({});
const orgFilters = DEFAULT_ORGANISATION_FILTERS;
type OrgReadArgs = {
  select: {
    orgMemberships: {
      select: {
        expertProfile: {
          select: { consultationPlans: { where: unknown; orderBy: unknown } };
        };
      };
    };
  };
};

const trendingRows = [{ id: "p1", webinars: [], classes: [] }];

const reads: [string, string, string, () => Promise<unknown>, (() => void)?][] =
  [
    [
      "class list",
      "classPlan",
      "findMany",
      () => classList(req("/api/plans/classes")),
    ],
    [
      "webinar list",
      "webinarPlan",
      "findMany",
      () => webinarList(req("/api/plans/webinars")),
    ],
    [
      "class list, trending page",
      "classPlan",
      "findMany",
      () => classList(req("/api/plans/classes?sort=trending")),
      () => (rows["classPlan.findMany"] = trendingRows),
    ],
    [
      "webinar list, trending page",
      "webinarPlan",
      "findMany",
      () => webinarList(req("/api/plans/webinars?sort=trending")),
      () => (rows["webinarPlan.findMany"] = trendingRows),
    ],
    [
      "consultation list",
      "consultationPlan",
      "findMany",
      () => consultationList(req("/api/plans/consultations")),
    ],
    [
      "mentorship list",
      "mentorshipPlan",
      "findMany",
      () => mentorshipList(req("/api/plans/mentorships")),
    ],
    [
      "consultation detail",
      "consultationPlan",
      "findUniqueOrThrow",
      () => consultationDetail(req("/x"), planParams("consultationPlanId")),
      () =>
        (rows["consultationPlan.findUniqueOrThrow"] = { id: "p1", topics: [] }),
    ],
    [
      "mentorship detail",
      "mentorshipPlan",
      "findUniqueOrThrow",
      () => mentorshipDetail(req("/x"), planParams("mentorshipPlanId")),
      () =>
        (rows["mentorshipPlan.findUniqueOrThrow"] = { id: "p1", topics: [] }),
    ],
    [
      "expert detail",
      "expertProfile",
      "findUnique",
      () => getExpertDetail("0190a000-0000-7000-8000-000000000001"),
    ],
    [
      "expert reviews",
      "expertReview",
      "findMany",
      () => getExpertReviews("0190a000-0000-7000-8000-000000000001"),
    ],
    ["home reviews", "expertReview", "findMany", () => getHomeReviews()],
    [
      "featured reviews",
      "expertReview",
      "findMany",
      () => getFeaturedReviews(),
    ],
    [
      "home stats by domain",
      "expertiseDomain",
      "findMany",
      () => getHomeStats(),
    ],
    [
      "organisation page",
      "organization",
      "findFirst",
      () => fetchOrgBySlug("acme"),
    ],
    ["programs topics", "topic", "findMany", () => getTopicsWithCount("all")],
    [
      "products listing",
      "digitalProduct",
      "findMany",
      () => listPublicDigitalProducts(productsQuery),
    ],
    [
      "product cards",
      "digitalProduct",
      "findMany",
      () => getExpertDigitalProducts("0190a000-0000-7000-8000-000000000001"),
    ],
    ["product topics", "expertProfile", "findMany", () => listProductTopics()],
    [
      "organisations directory",
      "organization",
      "findMany",
      () => getOrganisationsPage(orgFilters),
    ],
  ];

beforeEach(resetRecording);

it.each(
  reads.map(
    ([name, model, method, run, arrange]) =>
      [name, model, method, run, arrange ?? (() => undefined)] as const,
  ),
)(
  "%s reads its relation tree in one joined statement",
  async (_name, model, method, run, arrange) => {
    arrange();
    await run();
    const matching = calls.filter(
      (c) => c.model === model && c.method === method,
    );
    expect(matching.length).toBeGreaterThan(0);
    for (const call of matching) {
      expect(call.args).toEqual(
        expect.objectContaining({ relationLoadStrategy: "join" }),
      );
    }
  },
);

const tieBreak = { id: "asc" };

it("orders each list a consumer reads first or truncates", async () => {
  await getExpertDetail("0190a000-0000-7000-8000-000000000001");
  const detail = calls.find((c) => c.model === "expertProfile")!.args as {
    select: Record<string, { orderBy?: unknown }>;
  };
  expect(detail.select.consultationPlans.orderBy).toEqual([
    { durationInHours: "asc" },
    tieBreak,
  ]);
  expect(detail.select.mentorshipPlans.orderBy).toEqual([
    { durationInMonths: "asc" },
    tieBreak,
  ]);

  calls.length = 0;
  await getExpertReviews("0190a000-0000-7000-8000-000000000001");
  await getHomeReviews();
  await getFeaturedReviews();
  expect(calls).toHaveLength(3);
  for (const call of calls) {
    expect(call.args).toEqual(
      expect.objectContaining({
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      }),
    );
  }
  // The landing strip and the sign-in panel quote selected reviews: 4 stars and up,
  // with text, and never an organisation-only plan's. All three hold at once.
  for (const call of calls.slice(1)) {
    expect(call.args).toEqual(
      expect.objectContaining({
        where: expect.objectContaining({
          rating: { gte: 4 },
          AND: expect.arrayContaining([
            { reviewDescription: { not: null } },
            { reviewDescription: { not: "" } },
            PUBLIC_REVIEW_WHERE,
          ]),
        }),
      }),
    );
  }

  // A review of only spaces reaches neither list, so an empty strip is never shown.
  rows["expertReview.findMany"] = [{ id: "r1", reviewDescription: "   " }];
  expect(await getHomeReviews()).toEqual([]);
  expect(await getFeaturedReviews()).toEqual([]);

  calls.length = 0;
  await fetchOrgBySlug("acme");
  const org = calls[0].args as {
    select: Record<string, { orderBy?: unknown }>;
  };
  for (const list of [
    "consultationPlans",
    "mentorshipPlans",
    "webinarPlans",
    "classPlans",
    "orgMemberships",
  ]) {
    expect(org.select[list].orderBy).toEqual([{ createdAt: "asc" }, tieBreak]);
  }
});

it("every expert-level public review reader, and the profile's review count, leaves out organisation-only plans", async () => {
  const expertId = "0190a000-0000-7000-8000-000000000001";
  resetRecording();
  await getExpertDetail(expertId);
  await getExpertReviews(expertId);
  await getExpertReviewSummary(expertId);
  await getHomeReviews();
  await getFeaturedReviews();
  await getRecentReviews();
  const predicate = JSON.stringify(PUBLIC_REVIEW_WHERE);
  const reviewReads = calls.filter((c) => c.model === "expertReview");
  expect(reviewReads.map((c) => c.method)).toEqual([
    "findMany",
    "groupBy",
    "findMany",
    "findMany",
    "findMany",
  ]);
  for (const call of reviewReads) {
    expect(JSON.stringify(call.args.where)).toContain(predicate);
  }
  const detail = calls.find((c) => c.model === "expertProfile")!.args as {
    select: { _count: { select: { reviews: { where: unknown } } } };
  };
  expect(JSON.stringify(detail.select._count.select.reviews.where)).toContain(
    predicate,
  );
});

describe("the star samples nested in an expert row", () => {
  const EXPERT = "0190a000-0000-7000-8000-000000000001";
  const predicate = JSON.stringify(PUBLIC_REVIEW_WHERE);
  const readProfile = () =>
    expertProfile(req(`/api/user/experts/${EXPERT}`), {
      params: Promise.resolve({ id: EXPERT }),
    });
  const sampleFilters = () =>
    calls
      .filter((c) => c.model === "expertProfile")
      .map((c) => {
        const { select, include } = c.args as Record<
          "select" | "include",
          { reviews?: { where: unknown } } | undefined
        >;
        return (select ?? include)?.reviews?.where;
      })
      .filter(Boolean);

  beforeEach(() => {
    resetRecording();
    rows["expertProfile.findUnique"] = {
      userId: "owner",
      verificationStatus: "VERIFIED",
    };
  });

  it.each<[string, () => Promise<unknown>]>([
    ["curated expert rows", () => getCuratedExperts("rating")],
    ["a category's top experts", () => getTopExpertsInDomain("d1")],
    ["the default expert page", () => getDefaultExpertsPage("recommended", 10)],
    [
      "the filtered expert list route",
      () => expertList(req("/api/user/experts?search=design")),
    ],
    ["the expert profile route, signed out", readProfile],
  ])("%s leave out organisation-only plans", async (_name, read) => {
    await read();
    const filters = sampleFilters();
    expect(filters).toHaveLength(1);
    expect(JSON.stringify(filters[0])).toContain(predicate);
  });

  it("the expert's own profile read keeps every live review", async () => {
    (getSession as Mock).mockResolvedValueOnce({ user: { id: "owner" } });
    await readProfile();
    expect(sampleFilters()).toEqual([{ deletedAt: null }]);
  });
});

it("prices a person by the same calls on the list and the organisation page", async () => {
  await getOrganisationsPage(orgFilters);
  await fetchOrgBySlug("acme");
  const [list, page] = ["findMany", "findFirst"].map((method) => {
    const call = calls.find(
      (c) => c.model === "organization" && c.method === method,
    );
    const { where, orderBy } = (call?.args as OrgReadArgs).select.orgMemberships
      .select.expertProfile.select.consultationPlans;
    return { where, orderBy };
  });
  expect(page).toEqual(list);
  expect(list.where).toEqual(
    expect.objectContaining({ status: "PUBLISHED", archivedAt: null }),
  );
});
