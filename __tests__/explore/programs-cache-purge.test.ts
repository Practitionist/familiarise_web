/**
 * @vitest-environment node
 */

/**
 * Every write that changes what the explore Programs readers show clears their
 * "programs" data-cache tag after it commits, which is what lets those readers
 * hold hour-long windows. A 1:1 plan write clears the same helper's surfaces:
 * the expert page that sells it and the public review strips.
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
const mockOneOnOnePlan = vi.hoisted(() => ({
  findUnique: vi.fn(),
  findFirst: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  updateMany: vi.fn(),
  deleteMany: vi.fn(),
}));
const mockTx = {
  consultationPlan: mockOneOnOnePlan,
  mentorshipPlan: mockOneOnOnePlan,
  recording: { findMany: vi.fn().mockResolvedValue([]) },
  classPlan: { create: vi.fn(), update: vi.fn() },
  class: { create: vi.fn(), update: vi.fn(), findUnique: vi.fn() },
  classContent: { deleteMany: vi.fn() },
  webinarPlan: {
    update: vi.fn(),
    updateMany: vi.fn(),
    findMany: vi.fn(),
  },
  webinar: { findUnique: vi.fn(), updateMany: vi.fn() },
  appointment: { findMany: vi.fn().mockResolvedValue([]) },
  payment: { count: vi.fn().mockResolvedValue(0) },
  collaborator: { findMany: vi.fn().mockResolvedValue([]) },
  appointmentOccurrence: {
    findFirst: vi.fn().mockResolvedValue(null),
    updateMany: vi.fn().mockResolvedValue({ count: 0 }),
  },
  orgAuditLog: { create: vi.fn() },
  chatChannelDirtyMark: { createMany: vi.fn() },
};

const transaction = vi.hoisted(() => vi.fn());

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: (...args: unknown[]) => transaction(...args),
    get consultationPlan() {
      return mockOneOnOnePlan;
    },
    get mentorshipPlan() {
      return mockOneOnOnePlan;
    },
    mentorship: { count: vi.fn().mockResolvedValue(0) },
    expertProfile: { findFirst: vi.fn(), findUnique: vi.fn() },
    classPlan: {
      findUnique: vi.fn(),
      update: vi.fn(),
      create: vi.fn(),
      updateMany: vi.fn(),
    },
    webinarPlan: {
      findUnique: vi.fn(),
      update: vi.fn(),
      create: vi.fn(),
      updateMany: vi.fn(),
    },
    class: { findFirst: vi.fn(), update: vi.fn() },
    webinar: { findFirst: vi.fn() },
    appointmentOccurrence: {
      findMany: vi.fn().mockResolvedValue([]),
      count: vi.fn().mockResolvedValue(0),
    },
    collaborator: { findMany: vi.fn().mockResolvedValue([]) },
    orgMembership: { count: vi.fn().mockResolvedValue(0) },
    organization: { findMany: vi.fn() },
  },
}));

const mockPurge = vi.hoisted(() => ({
  revalidateTag: vi.fn(),
  revalidatePath: vi.fn(),
}));
vi.mock("next/cache", () => ({
  __esModule: true,
  revalidateTag: (...a: unknown[]) => mockPurge.revalidateTag(...a),
  revalidatePath: (...a: unknown[]) => mockPurge.revalidatePath(...a),
  unstable_cache: <T>(fn: T) => fn,
}));

vi.mock("../../lib/auth-server", () => ({
  __esModule: true,
  getSession: vi.fn().mockResolvedValue({
    user: { id: "user-1", role: "EXPERT", expertProfileId: "cp-1" },
  }),
}));

vi.mock("../../lib/auth-helpers", async () => ({
  __esModule: true,
  ...(await vi.importActual<typeof import("../../lib/auth-helpers")>(
    "../../lib/auth-helpers",
  )),
  requireApiAuth: async () => ({
    session: {
      user: { id: "user-1", role: "EXPERT", expertProfileId: "cp-1" },
    },
  }),
  requireOrgAccess: async () => ({ member: { id: "member-1" } }),
  authorizeEventAccess: async () => null,
}));

vi.mock("../../lib/verification", () => ({
  __esModule: true,
  checkExpertVerification: vi
    .fn()
    .mockResolvedValue({ isVerified: true, status: "VERIFIED" }),
}));

vi.mock("../../lib/novu/stage-then-attempt", () => ({
  flushNotificationsAfter: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../lib/collaborators/notifications", () => ({
  sendOwedCohostEmails: vi.fn().mockResolvedValue(undefined),
  stageCollaboratorNotifications: vi.fn(),
}));

vi.mock("../../lib/booking/feasibility", async () => ({
  ...(await vi.importActual<typeof import("../../lib/booking/feasibility")>(
    "../../lib/booking/feasibility",
  )),
  planPublishFeasibility: vi
    .fn()
    .mockResolvedValue({ refusal: null, warnings: [] }),
}));
vi.mock(
  "../../utils/contentValidation",
  async () =>
    await vi.importActual<typeof import("../fixtures/content-validation-stub")>(
      "../fixtures/content-validation-stub",
    ),
);
vi.mock("../../lib/topics", () => ({
  __esModule: true,
  findOrCreateTopics: vi.fn().mockResolvedValue(["topic-1"]),
  transformNestedPlanTopics: vi.fn((row: unknown) => row),
  transformTopicsToStrings: (row: unknown) => row,
}));
vi.mock("../../lib/data/plan-details", () => ({
  fetchWebinarPlanDetail: vi.fn(),
  fetchClassPlanDetail: vi.fn(),
}));

import "../fixtures/erasure-side-legs-free";
vi.mock("../../lib/digital-products/erasure", () => ({
  scrubDigitalProductsTx: vi.fn(async () => []),
  purgeErasedCreatorFiles: vi.fn(async () => []),
}));
import "../fixtures/host-slots-free";
import "../fixtures/host-time-locks-free";
import { readFileSync } from "fs";
import { join } from "path";
import { NextRequest } from "next/server";
import prisma from "@/lib/prisma";
import {
  PATCH as classCrudPatch,
  POST as classCrudPost,
} from "@/app/api/bookings/classes/crud-with-plan/route";
import { PATCH as webinarCrudPatch } from "@/app/api/bookings/webinars/crud-with-plan/route";
import { PATCH as classArchive } from "@/app/api/plans/classes/[classPlanId]/route";
import { PATCH as webinarArchive } from "@/app/api/plans/webinars/[webinarPlanId]/route";
import * as consultationRoute from "@/app/api/plans/consultations/[consultationPlanId]/route";
import { POST as consultationPost } from "@/app/api/plans/consultations/route";
import * as mentorshipRoute from "@/app/api/plans/mentorships/[mentorshipPlanId]/route";
import { POST as mentorshipPost } from "@/app/api/plans/mentorships/route";
import { PUT as classInstancePut } from "@/app/api/bookings/classes/[classId]/route";
import { DELETE as orgCatalogDelete } from "@/app/api/organizations/[orgId]/catalog/route";
import {
  ErasureBlockedByBookingsError,
  purgePublicFootprint,
  readPublicFootprint,
  scrubUser,
  type PublicFootprint,
} from "@/lib/compliance/erasure/scrub-user";
import { afterCollaborationEnded } from "@/lib/collaborators/ending";
import type { EndedCollaboration } from "@/lib/collaborators/ending";

const db = prisma as unknown as Record<string, Record<string, Mock>>;

const json = (method: string, body: unknown) =>
  new NextRequest("http://localhost/api/x", {
    method,
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  });

const PLAN_ROW = {
  id: "plan-1",
  expertProfileId: "cp-1",
  expertProfile: { id: "cp-1", userId: "user-1" },
  organizationId: null,
  archivedAt: null,
  topics: [],
  classContents: [],
  classes: [],
  webinars: [],
  durationInHours: 1,
  sessionsPerWeek: 1,
  durationInMonths: 1,
  sessionDurationInHours: 1,
  pricePaise: 200_000,
  totalSessions: 4,
  screenShare: "P720",
};

const CLASS_POST_BODY = {
  expertProfileId: "cp-1",
  title: "Advanced Pottery",
  description: "A long enough description to satisfy the plan schema rules.",
  durationInMonths: 1,
  pricePaise: 200_000,
  priceCurrency: "INR",
  maxParticipants: 10,
  language: "English",
  level: "BEGINNER",
  sessionsPerWeek: 1,
  sessionDurationInHours: 1,
  topics: ["pottery"],
  learningOutcomes: ["Throw a bowl"],
  startDate: "2031-03-03T10:00:00.000Z",
  classContents: [
    { title: "Week one", description: "Wedging clay", hoursAllotted: 1 },
  ],
};

const ended = (wasOnTeam: boolean) =>
  ({
    collaborator: { id: "col-1" },
    ref: { planType: "class", planId: "plan-1" },
    userId: "user-2",
    wasOnTeam,
    revocationGeneration: null,
    notices: {},
  }) as unknown as EndedCollaboration;

beforeEach(() => {
  vi.clearAllMocks();
  transaction.mockReset();
  transaction.mockImplementation(async (callback: (tx: unknown) => unknown) =>
    callback(mockTx),
  );
  db.expertProfile.findFirst.mockResolvedValue({
    id: "cp-1",
    userId: "user-1",
    user: { timezone: "Asia/Kolkata" },
  });
  db.classPlan.findUnique.mockResolvedValue(PLAN_ROW);
  db.webinarPlan.findUnique.mockResolvedValue(PLAN_ROW);
  db.classPlan.update.mockResolvedValue({ id: "plan-1", archivedAt: null });
  db.webinarPlan.update.mockResolvedValue({ id: "plan-1", archivedAt: null });
  db.webinar.findFirst.mockResolvedValue({
    id: "web-1",
    status: "SCHEDULED",
    appointment: null,
  });
  db.class.update.mockResolvedValue({
    id: "class-1",
    classPlan: { expertProfileId: "cp-1", organizationId: "org-1" },
  });
  db.organization.findMany.mockResolvedValue([{ slug: "acme" }]);
  mockTx.webinarPlan.findMany.mockResolvedValue([
    { expertProfileId: "cp-1", organizationId: "org-1" },
  ]);
  mockTx.classPlan.create.mockResolvedValue({
    id: "plan-1",
    title: "Advanced Pottery",
    topics: [],
    classContents: [],
    expertProfileId: "cp-1",
    organizationId: "org-1",
    expertProfile: { id: "cp-1" },
    faqs: [],
  });
  mockTx.class.create.mockResolvedValue({
    id: "class-1",
    classPlan: { topics: [], classContents: [] },
    appointment: null,
  });
  mockTx.classPlan.update.mockResolvedValue(PLAN_ROW);
  mockTx.webinarPlan.update.mockResolvedValue(PLAN_ROW);
  mockTx.webinarPlan.updateMany.mockResolvedValue({ count: 1 });
  mockTx.webinar.findUnique.mockResolvedValue({
    id: "web-1",
    status: "SCHEDULED",
    appointment: null,
  });
  db.classPlan.updateMany.mockResolvedValue({ count: 1 });
  db.webinarPlan.updateMany.mockResolvedValue({ count: 1 });
});

const WRITES: [string, number, () => Promise<Response>][] = [
  [
    "class plan archive (PATCH /api/plans/classes/[id])",
    200,
    () =>
      classArchive(json("PATCH", { archived: true }), {
        params: Promise.resolve({ classPlanId: "plan-1" }),
      }),
  ],
  [
    "webinar plan archive (PATCH /api/plans/webinars/[id])",
    200,
    () =>
      webinarArchive(json("PATCH", { archived: false }), {
        params: Promise.resolve({ webinarPlanId: "plan-1" }),
      }),
  ],
  [
    "class create with plan (POST crud-with-plan)",
    201,
    () => classCrudPost(json("POST", CLASS_POST_BODY)),
  ],
  [
    "class plan edit (PATCH crud-with-plan)",
    200,
    () => classCrudPatch(json("PATCH", { id: "plan-1", title: "Renamed" })),
  ],
  [
    "webinar plan edit (PATCH crud-with-plan)",
    200,
    () =>
      webinarCrudPatch(
        json("PATCH", { id: "plan-1", webinarId: "web-1", title: "Renamed" }),
      ),
  ],
  [
    "class batch edit (PUT /api/bookings/classes/[id])",
    200,
    () =>
      classInstancePut(
        json("PUT", {
          schedulingPeriodStartsAt: "2031-03-03T10:00:00.000Z",
          schedulingPeriodEndsAt: "2031-04-03T10:00:00.000Z",
        }),
        { params: Promise.resolve({ classId: "class-1" }) },
      ),
  ],
  [
    "org catalog archive (DELETE /api/organizations/[id]/catalog)",
    200,
    () => {
      return orgCatalogDelete(
        json("DELETE", { kind: "WEBINAR", planIds: ["plan-1"] }),
        { params: Promise.resolve({ orgId: "org-1" }) },
      );
    },
  ],
];

describe("a successful plan write clears the programs tag", () => {
  it.each(WRITES)("%s", async (_name, status, run) => {
    const response = await run();

    expect(response.status).toBe(status);
    expect(mockPurge.revalidateTag).toHaveBeenCalledWith("programs");
  });

  // The owner archives and edits a plan with no org, so only the org writes ask for an org page.
  const expertOnly = ([name]: [string, ...unknown[]]) =>
    /plan archive|plan edit/.test(name);
  it.each(WRITES.filter((w) => !expertOnly(w)))(
    "%s clears the expert page and the org page",
    async (_name, _status, run) => {
      await run();

      expect(mockPurge.revalidatePath).toHaveBeenCalledWith(
        "/explore/experts/cp-1",
      );
      expect(mockPurge.revalidatePath).toHaveBeenCalledWith(
        "/explore/enterprise/organisations/acme",
      );
    },
  );

  it.each(WRITES.filter(expertOnly))(
    "%s clears the expert page only",
    async (_name, _status, run) => {
      await run();

      expect(mockPurge.revalidatePath).toHaveBeenCalledWith(
        "/explore/experts/cp-1",
      );
      expect(db.organization.findMany).not.toHaveBeenCalled();
    },
  );

  it("a refused write leaves the tag alone", async () => {
    db.classPlan.findUnique.mockResolvedValue({
      ...PLAN_ROW,
      expertProfile: { id: "cp-9", userId: "someone-else" },
    });

    const response = await classArchive(json("PATCH", { archived: true }), {
      params: Promise.resolve({ classPlanId: "plan-1" }),
    });

    expect(response.status).toBe(403);
    expect(mockPurge.revalidateTag).not.toHaveBeenCalled();
    expect(mockPurge.revalidatePath).not.toHaveBeenCalled();
  });
});

const ONE_ON_ONE_ROW = {
  id: "plan-1",
  expertProfileId: "cp-1",
  expertProfile: { id: "cp-1", userId: "user-1" },
  organizationId: null as string | null,
  archivedAt: null,
  status: "PUBLISHED",
  pricePaise: 500_000,
  durationInHours: 1,
  sessionsPerWeek: 1,
  sessionDurationInHours: 1,
  totalSessions: 4,
  durationInMonths: 1,
  durationInWeeks: null,
  topics: [],
};
const ONE_ON_ONE_POST_BODY = {
  expertProfileId: "cp-1",
  title: "Career advice",
  description: "A long enough description to satisfy the plan schema rules.",
  pricePaise: 500_000,
  language: "English",
  level: "BEGINNER",
  topics: ["careers"],
  learningOutcomes: ["Plan the next move"],
};
const consultationParams = {
  params: Promise.resolve({ consultationPlanId: "plan-1" }),
};
const mentorshipParams = {
  params: Promise.resolve({ mentorshipPlanId: "plan-1" }),
};

const ONE_ON_ONE_EDITS: [string, () => Promise<Response>][] = [
  [
    "consultation plan PUT",
    () =>
      consultationRoute.PUT(
        json("PUT", { title: "Renamed" }),
        consultationParams,
      ),
  ],
  [
    "consultation plan DELETE",
    () => consultationRoute.DELETE(json("DELETE", {}), consultationParams),
  ],
  [
    "mentorship plan PUT",
    () =>
      mentorshipRoute.PUT(json("PUT", { title: "Renamed" }), mentorshipParams),
  ],
  [
    "mentorship plan DELETE",
    () => mentorshipRoute.DELETE(json("DELETE", {}), mentorshipParams),
  ],
];
const ONE_ON_ONE_ARCHIVES: [string, () => Promise<Response>][] = [
  [
    "consultation plan PATCH",
    () =>
      consultationRoute.PATCH(
        json("PATCH", { archived: true }),
        consultationParams,
      ),
  ],
  [
    "mentorship plan PATCH",
    () =>
      mentorshipRoute.PATCH(
        json("PATCH", { archived: true }),
        mentorshipParams,
      ),
  ],
];
const ONE_ON_ONE_CREATES: [string, () => Promise<Response>][] = [
  [
    "consultation plan POST",
    () =>
      consultationPost(
        json("POST", { ...ONE_ON_ONE_POST_BODY, durationInHours: 1 }),
      ),
  ],
  [
    "mentorship plan POST",
    () =>
      mentorshipPost(
        json("POST", {
          ...ONE_ON_ONE_POST_BODY,
          durationInMonths: 1,
          sessionsPerWeek: 1,
          sessionDurationInHours: 1,
          emailSupport: "GENERAL",
        }),
      ),
  ],
];

describe("a 1:1 plan write clears the expert page and the review strips", () => {
  const stored = (over: Partial<typeof ONE_ON_ONE_ROW> = {}) => {
    const row = { ...ONE_ON_ONE_ROW, ...over };
    for (const read of ["findUnique", "findFirst", "create", "update"] as const)
      mockOneOnOnePlan[read].mockResolvedValue(row);
    mockOneOnOnePlan.updateMany.mockResolvedValue({ count: 1 });
    mockOneOnOnePlan.deleteMany.mockResolvedValue({ count: 1 });
  };
  const expectNoPurge = () => {
    expect(mockPurge.revalidateTag).not.toHaveBeenCalled();
    expect(mockPurge.revalidatePath).not.toHaveBeenCalled();
  };

  it.each([...ONE_ON_ONE_EDITS, ...ONE_ON_ONE_ARCHIVES, ...ONE_ON_ONE_CREATES])(
    "%s",
    async (_name, run) => {
      stored();
      // A purge before the commit would leave the cache cleared against unchanged data.
      transaction.mockImplementation(async (callback) => {
        const result = await callback(mockTx);
        expectNoPurge();
        return result;
      });

      expect((await run()).ok).toBe(true);

      expect(mockPurge.revalidateTag).toHaveBeenCalledWith("reviews");
      expect(mockPurge.revalidatePath.mock.calls).toEqual([
        ["/explore/experts/cp-1"],
      ]);
    },
  );

  it.each(ONE_ON_ONE_EDITS)(
    "%s of an organisation's plan clears that organisation's page too",
    async (_name, run) => {
      stored({ organizationId: "org-1" });

      expect((await run()).ok).toBe(true);

      expect(mockPurge.revalidatePath.mock.calls).toEqual([
        ["/explore/experts/cp-1"],
        ["/explore/enterprise/organisations"],
        ["/explore/enterprise/organisations/acme"],
      ]);
    },
  );

  it.each(ONE_ON_ONE_ARCHIVES)(
    "%s refused on an organisation's plan clears nothing",
    async (_name, run) => {
      stored({ organizationId: "org-1" });

      expect((await run()).status).toBe(403);
      expectNoPurge();
    },
  );
});

describe("an accepted co-host leaving changes the card", () => {
  it("clears the tag when someone on the team is removed", async () => {
    await afterCollaborationEnded(ended(true), "collaborator.removed");

    expect(mockPurge.revalidateTag).toHaveBeenCalledWith("programs");
  });

  it("leaves it when only an invitation ended", async () => {
    await afterCollaborationEnded(ended(false), "collaborator.declined");

    expect(mockPurge.revalidateTag).not.toHaveBeenCalled();
  });
});

describe("erasing a user clears the surfaces that showed them", () => {
  const nobody: PublicFootprint = {
    profileId: null,
    orgSlugs: [],
    hasReviews: false,
  };
  const pageOf = (slug: string) => `/explore/enterprise/organisations/${slug}`;

  it.each([
    ["an expert", { ...nobody, profileId: "cp-1" }, true, []],
    ["a reviewer", { ...nobody, hasReviews: true }, true, []],
    ["an org member", { ...nobody, orgSlugs: ["acme"] }, false, ["acme"]],
    ["a learner nobody shows", nobody, false, []],
  ])("%s", (_who, footprint, programs, orgs) => {
    purgePublicFootprint(footprint);

    expect(
      mockPurge.revalidateTag.mock.calls.some(([tag]) => tag === "programs"),
    ).toBe(programs);
    const orgPages = mockPurge.revalidatePath.mock.calls
      .map(([path]) => String(path))
      .filter((path) => path.startsWith(pageOf("")));
    expect(orgPages).toEqual(orgs.map(pageOf));
  });

  it("reads the profile, org slugs and reviews the user still has", async () => {
    const db = {
      expertProfile: {
        findFirst: vi.fn().mockResolvedValue({ id: "cp-1" }),
      },
      orgMembership: {
        findMany: vi
          .fn()
          .mockResolvedValue([{ organization: { slug: "acme" } }]),
      },
      expertReview: { count: vi.fn().mockResolvedValue(2) },
    };

    expect(await readPublicFootprint(db as never, "user-1")).toEqual({
      profileId: "cp-1",
      orgSlugs: ["acme"],
      hasReviews: true,
    });
  });

  const erasable = {
    id: "user-1",
    email: "a@b.c",
    erasedAt: null,
    pseudonymousId: null,
    razorpayCustomerId: null,
    image: null,
    profileDisplayImage: null,
  };

  it("purges nothing when the user does not exist", async () => {
    const db = { user: { findUnique: vi.fn().mockResolvedValue(null) } };

    await expect(scrubUser(db as never, "user-1")).rejects.toMatchObject({
      httpStatus: 404,
    });
    expect(mockPurge.revalidateTag).not.toHaveBeenCalled();
    expect(mockPurge.revalidatePath).not.toHaveBeenCalled();
  });

  it("purges nothing when a booking stops the scrub and it rolls back", async () => {
    const db = {
      user: { findUnique: vi.fn().mockResolvedValue(erasable) },
      orgMembership: { findMany: vi.fn().mockResolvedValue([]) },
      payoutAccount: { findMany: vi.fn().mockResolvedValue([]) },
      $transaction: vi.fn().mockRejectedValue(
        new ErasureBlockedByBookingsError({
          kind: "held",
          held: {},
        } as never),
      ),
    };

    await expect(scrubUser(db as never, "user-1")).rejects.toBeInstanceOf(
      ErasureBlockedByBookingsError,
    );
    expect(mockPurge.revalidateTag).not.toHaveBeenCalled();
    expect(mockPurge.revalidatePath).not.toHaveBeenCalled();
  });
});

describe("writes whose handlers need a whole checkout to run", () => {
  const read = (rel: string) =>
    readFileSync(join(process.cwd(), rel), "utf8").replace(/^\s*\/\/.*$/gm, "");

  // Each file commits its write, then calls the helper; none is inside a transaction callback.
  it.each([
    "app/api/bookings/webinars/crud-with-plan/route.ts",
    "app/api/bookings/classes/[classId]/route.ts",
    "app/api/organizations/[orgId]/catalog/route.ts",
    "lib/storage/image-upload.ts",
    "lib/collaborators/service.ts",
  ])("%s calls purgeProgramSurfaces", (rel) => {
    expect(read(rel)).toMatch(/\bpurge(Program|Plan)Surfaces\(/);
  });

  it("the scrub purges after its transaction", () => {
    const scrub = read("lib/compliance/erasure/scrub-user.ts");
    expect(
      scrub.indexOf("purgePublicFootprint(await readPublicFootprint("),
    ).toBeGreaterThan(
      scrub.indexOf("await prisma.$transaction(async (tx) => {"),
    );
  });

  it("the helper clears the programs tag and the expert purge includes it", () => {
    const src = read("lib/data/public-cache.ts");
    expect(src).toMatch(
      /export function purgeProgramSurfaces\(\): void \{\s*revalidateTag\(PROGRAMS_TAG\);/,
    );
    expect(src).toMatch(
      /export function purgeExpertSurfaces[\s\S]*?purgeProgramSurfaces\(\);/,
    );
  });
});
