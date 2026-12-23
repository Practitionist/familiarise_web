/**
 * @vitest-environment node
 */

/**
 * The three guards the list and dashboard routes share answer exactly what
 * each route answered before they were lifted out: the same status, the same
 * body, the same membership read.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const mockFindMemberships = vi.hoisted(() => vi.fn());
const mockFindProfile = vi.hoisted(() => vi.fn());
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    orgMembership: { findMany: (...a: unknown[]) => mockFindMemberships(...a) },
    learnerProfile: { findUnique: (...a: unknown[]) => mockFindProfile(...a) },
  },
}));

import {
  readEventListQuery,
  occurrenceBetween,
} from "@/lib/api/bookings/event-list-query";
import {
  bookingListOrgFilter,
  resolveCallerScope,
} from "@/lib/api/scope/caller-scope";
import { openConsulteeRead } from "@/lib/api/scope/consultee-access";

beforeEach(() => {
  vi.clearAllMocks();
  mockFindMemberships.mockResolvedValue([]);
});

const body = async (response: Response) => ({
  status: response.status,
  json: await response.json(),
});

describe("resolveCallerScope", () => {
  it("reads the caller's ACTIVE memberships and answers the personal scope by default", async () => {
    const out = await resolveCallerScope({
      rawOrgScope: null,
      user: { id: "u1", role: "LEARNER" },
    });

    expect(out).toEqual({ ok: true, scope: { kind: "personal" } });
    expect(mockFindMemberships).toHaveBeenCalledWith({
      where: { userId: "u1", status: "ACTIVE" },
      select: {
        organizationId: true,
        status: true,
        role: true,
        organization: { select: { status: true } },
      },
    });
  });

  it("opens `all` to a role that is not privileged, because the caller's own rows are all it reaches", async () => {
    const out = await resolveCallerScope({
      rawOrgScope: "all",
      user: { id: "u1", role: "LEARNER" },
    });
    expect(out).toEqual({ ok: true, scope: { kind: "all" } });
  });

  it("refuses an org the caller is not in with the 403 body the routes returned", async () => {
    const out = await resolveCallerScope({
      rawOrgScope: "org-9",
      user: { id: "u1", role: "LEARNER" },
    });

    if (out.ok) throw new Error("expected a refusal");
    expect(await body(out.response)).toEqual({
      status: 403,
      json: {
        error: "You are not an active member of org org-9.",
        code: "ORG_MEMBERSHIP_REQUIRED",
      },
    });
  });

  it("reads another user's memberships when the route reads that user's profile", async () => {
    await resolveCallerScope({
      rawOrgScope: null,
      user: { id: "admin", role: "ADMIN" },
      membershipUserId: "profile-owner",
    });
    expect(mockFindMemberships.mock.calls[0][0].where.userId).toBe(
      "profile-owner",
    );
  });
});

describe("readEventListQuery", () => {
  const read = (
    query: string,
    user: Partial<Parameters<typeof readEventListQuery>[0]["user"]> = {},
    options: { noun?: "webinars" | "classes"; refuse?: boolean } = {},
  ) =>
    readEventListQuery({
      searchParams: new URLSearchParams(query),
      user: { id: "u1", role: "CONSULTANT", ...user },
      noun: options.noun ?? "webinars",
      refuseDatesOnUnscheduled: options.refuse ?? true,
    });

  it("refuses another learner's profile and another expert's profile, naming the noun", async () => {
    const learner = await read("learnerProfileId=ce-2", {
      learnerProfileId: "ce-1",
    });
    const expert = await read(
      "expertProfileId=cp-2",
      { expertProfileId: "cp-1" },
      { noun: "classes" },
    );

    if (learner.ok || expert.ok) throw new Error("expected refusals");
    expect(await body(learner.response)).toEqual({
      status: 403,
      json: { error: "You can only view your own enrolled webinars" },
    });
    expect(await body(expert.response)).toEqual({
      status: 403,
      json: { error: "You can only view your own classes" },
    });
  });

  it("fills in the caller's own profile when none is named, and refuses a caller with none", async () => {
    const own = await read("", { learnerProfileId: "ce-1" });
    const none = await read("", {}, { noun: "classes" });

    expect(own).toMatchObject({
      ok: true,
      learnerProfileId: "ce-1",
      expertProfileId: null,
    });
    if (none.ok) throw new Error("expected a refusal");
    expect(await body(none.response)).toEqual({
      status: 403,
      json: {
        error: "You are not authorized to view classes without a profile",
      },
    });
  });

  it("lets ADMIN and STAFF read any profile or none", async () => {
    const out = await read("expertProfileId=cp-9", { role: "ADMIN" });
    expect(out).toMatchObject({ ok: true, expertProfileId: "cp-9" });
  });

  it("answers 400 INVALID_DATE for an unparsable range", async () => {
    const out = await read("expertProfileId=cp-1&startDate=nope", {
      expertProfileId: "cp-1",
    });

    if (out.ok) throw new Error("expected a refusal");
    const { status, json } = await body(out.response);
    expect(status).toBe(400);
    expect(json.code).toBe("INVALID_DATE");
  });

  it("refuses dates on the unscheduled list only where the route asks it", async () => {
    const query =
      "expertProfileId=cp-1&unscheduled=1&startDate=2026-11-01T00:00:00.000Z&endDate=2026-11-30T00:00:00.000Z";
    const user = { expertProfileId: "cp-1" };
    const refused = await read(query, user, { refuse: true });
    const ignored = await read(query, user, { refuse: false, noun: "classes" });

    if (refused.ok) throw new Error("expected a refusal");
    expect(await body(refused.response)).toEqual({
      status: 400,
      json: {
        error:
          "Unscheduled webinars have no dates, so they can't be filtered by a date range. Clear the dates and try again.",
        code: "INVALID_QUERY",
      },
    });
    expect(ignored).toMatchObject({ ok: true, unscheduled: true });
  });

  it("hands back the resolved org scope with the filters", async () => {
    const out = await read("expertProfileId=cp-1&orgScope=all", {
      expertProfileId: "cp-1",
    });
    expect(out).toMatchObject({ ok: true, scope: { kind: "all" } });
  });

  it("builds the occurrence window the date filters share", () => {
    expect(occurrenceBetween("2026-11-01", "2026-11-30")).toEqual({
      occurrences: {
        some: {
          startsAt: {
            gte: new Date("2026-11-01"),
            lte: new Date("2026-11-30"),
          },
        },
      },
    });
  });
});

describe("openConsulteeRead", () => {
  const open = (
    consulteeId: string,
    user: Parameters<typeof openConsulteeRead>[0]["user"],
  ) => openConsulteeRead({ consulteeId, user, deniedMessage: "Not yours" });

  it("refuses a learner reading someone else's profile before it reads anything", async () => {
    const out = await open("ce-2", {
      role: "LEARNER",
      learnerProfileId: "ce-1",
    });

    if (out.ok) throw new Error("expected a refusal");
    expect(await body(out.response)).toEqual({
      status: 403,
      json: { error: "Not yours" },
    });
    expect(mockFindProfile).not.toHaveBeenCalled();
  });

  it("answers 400 for an empty id and 404 for a profile that is gone", async () => {
    const missing = await open("", { role: "ADMIN" });
    mockFindProfile.mockResolvedValueOnce(null);
    const gone = await open("ce-9", { role: "ADMIN" });

    if (missing.ok || gone.ok) throw new Error("expected refusals");
    expect(await body(missing.response)).toEqual({
      status: 400,
      json: { error: "Consultee ID is required" },
    });
    expect(await body(gone.response)).toEqual({
      status: 404,
      json: { error: "Consultee profile not found" },
    });
  });

  it("answers the profile's user for the learner who owns it", async () => {
    mockFindProfile.mockResolvedValueOnce({ userId: "u1" });
    const out = await open("ce-1", {
      role: "LEARNER",
      learnerProfileId: "ce-1",
    });

    expect(out).toEqual({ ok: true, userId: "u1" });
    expect(mockFindProfile).toHaveBeenCalledWith({
      where: { id: "ce-1" },
      select: { userId: true },
    });
  });
});

describe("bookingListOrgFilter", () => {
  const PERSONAL = {
    OR: [{ appointment: null }, { appointment: { organizationId: null } }],
  };
  const filter = (rawOrgScope: string | null, role = "LEARNER") =>
    bookingListOrgFilter({ rawOrgScope, user: { id: "u1", role } });

  it("is personal for `mine`, `personal` and an absent scope of a role that is not privileged", async () => {
    for (const raw of ["mine", "personal", null]) {
      expect(await filter(raw)).toEqual({ ok: true, where: PERSONAL });
    }
    expect(mockFindMemberships).not.toHaveBeenCalled();
  });

  it("filters nothing for an absent scope of ADMIN or STAFF, and for `all`", async () => {
    expect(await filter(null, "ADMIN")).toEqual({ ok: true, where: {} });
    expect(await filter("all")).toEqual({ ok: true, where: {} });
  });

  it("pins the org of a member and refuses an org the caller is not in", async () => {
    mockFindMemberships.mockResolvedValue([
      {
        organizationId: "org-1",
        status: "ACTIVE",
        role: "OWNER",
        organization: { status: "ACTIVE" },
      },
    ]);
    expect(await filter("org-1")).toEqual({
      ok: true,
      where: { appointment: { organizationId: "org-1" } },
    });

    const refused = await filter("org-9");
    if (refused.ok) throw new Error("expected a refusal");
    expect(refused.response.status).toBe(403);
  });
});
