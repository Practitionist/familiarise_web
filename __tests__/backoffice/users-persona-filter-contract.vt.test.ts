/**
 * @vitest-environment node
 */

/**
 * The user directory sends what GET /api/admin/users parses: the role, status
 * and verified filters reach the query, a search is read as a user id, a
 * phone number or part of a name or email, and an unknown value is ignored.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mockFindMany = vi.hoisted(() => vi.fn());
const mockCount = vi.hoisted(() => vi.fn());

vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../lib/auth-helpers", () => ({
  requireBackofficeSurface: async () => ({ error: null }),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    user: {
      findMany: (...args: unknown[]) => mockFindMany(...args),
      count: (...args: unknown[]) => mockCount(...args),
    },
  },
}));

import { GET } from "@/app/api/admin/users/route";
import { accountStateWhere } from "@/lib/backoffice/account-state-where";
import {
  ACCOUNT_STATES,
  type AccountState,
} from "@/lib/backoffice/account-status";
import {
  userListPageSchema,
  userListSearchParams,
  type UserRoleFilter,
  type UserVerifiedFilter,
} from "@/lib/backoffice/people-list-schemas";

const NOW = new Date("2026-12-10T06:30:00.000Z");
const NO_FILTERS = {
  page: 1,
  search: "",
  role: null,
  status: null,
  verified: null,
};

async function call(params: URLSearchParams) {
  const res = await GET(
    new NextRequest(`https://x.test/api/admin/users?${params}`),
  );
  expect(res.status).toBe(200);
  return res;
}

async function whereFor(params: URLSearchParams) {
  await call(params);
  return mockFindMany.mock.calls[0][0].where;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers().setSystemTime(NOW);
  mockFindMany.mockResolvedValue([]);
  mockCount.mockResolvedValue(0);
});
afterEach(() => vi.useRealTimers());

describe("role filter", () => {
  it.each<[UserRoleFilter, Record<string, unknown>]>([
    ["EXPERT", { expertProfile: { isNot: null } }],
    ["LEARNER", { learnerProfile: { isNot: null } }],
    ["ORG_OPERATOR", { role: "ORG_OPERATOR" }],
    ["STAFF", { role: "STAFF" }],
    ["ADMIN", { role: "ADMIN" }],
  ])("%s reaches the query", async (role, filter) => {
    const params = userListSearchParams({ ...NO_FILTERS, role });
    expect(await whereFor(params)).toEqual(filter);
  });

  it("a persona is sent as a profile filter, never as a stored role", () => {
    const params = userListSearchParams({ ...NO_FILTERS, role: "EXPERT" });
    expect(params.get("persona")).toBe("EXPERT");
    expect(params.has("role")).toBe(false);
  });

  it("sends nothing for no filter, and the route ignores unknown values", async () => {
    const none = userListSearchParams(NO_FILTERS);
    expect([...none.keys()]).toEqual(["page"]);
    expect(
      await whereFor(
        new URLSearchParams({
          persona: "CONSULTANT",
          status: "GONE",
          verified: "maybe",
        }),
      ),
    ).toEqual({});
  });
});

describe("status filter", () => {
  it.each<[AccountState]>(ACCOUNT_STATES.map((state) => [state]))(
    "%s filters by the status rule",
    async (status) => {
      const params = userListSearchParams({ ...NO_FILTERS, status });
      expect(params.get("status")).toBe(status);
      expect(await whereFor(params)).toEqual({
        AND: [accountStateWhere(status, NOW)],
      });
    },
  );
});

describe("verified filter", () => {
  it.each<[UserVerifiedFilter, unknown]>([
    ["yes", "VERIFIED"],
    ["no", { not: "VERIFIED" }],
  ])("%s keeps experts by their verification state", async (verified, is) => {
    const params = userListSearchParams({ ...NO_FILTERS, verified });
    expect(await whereFor(params)).toEqual({
      AND: [{ expertProfile: { is: { verificationStatus: is } } }],
    });
  });
});

describe("search", () => {
  const searchWhere = async (search: string) =>
    (await whereFor(userListSearchParams({ ...NO_FILTERS, search }))).AND[0];

  it.each(["+91 98765 43210", "9876543210", "09876543210", "919876543210"])(
    "the phone number %s matches the one form a phone is stored in",
    async (typed) => {
      expect(await searchWhere(typed)).toEqual({ phone: "+919876543210" });
    },
  );

  it("a uuid is matched as the user id alone, in its stored lower case", async () => {
    expect(await searchWhere("0193A8F2-7B1C-7C3E-9F00-1A2B3C4D5E6F")).toEqual({
      id: "0193a8f2-7b1c-7c3e-9f00-1a2b3c4d5e6f",
    });
  });

  it.each([
    ["a cuid", "cm3k2j1x80000abcd1234efgh"],
    ["a 32-character auth id", "Ab3dE6gH9jK2mN5pQ8sT1vW4yZ7bC0dF"],
  ])(
    "%s is no row id, so it never reaches the id column",
    async (_name, id) => {
      expect(Object.keys(await searchWhere(id))).toEqual(["OR"]);
    },
  );

  it("an organisation filter keeps that organisation's active members", async () => {
    const orgId = "0193a8f2-7b1c-7c3e-9f00-1a2b3c4d5e6f";
    expect(await whereFor(new URLSearchParams({ orgId }))).toEqual({
      orgMemberships: { some: { organizationId: orgId, status: "ACTIVE" } },
    });
  });

  it("an organisation filter that is not an id is ignored, never compared with the id column", async () => {
    expect(await whereFor(new URLSearchParams({ orgId: "acme" }))).toEqual({});
  });

  it("anything else is part of a name or an email, never an id", async () => {
    expect(await searchWhere("priya")).toEqual({
      OR: [
        { name: { contains: "priya", mode: "insensitive" } },
        { email: { contains: "priya", mode: "insensitive" } },
      ],
    });
  });
});

describe("the page", () => {
  it("reads each person's status, verification and last session in the one joined statement", async () => {
    mockCount.mockResolvedValue(1);
    mockFindMany.mockResolvedValue([
      {
        id: "u-1",
        name: "Ravi",
        email: "ravi@example.test",
        image: null,
        role: "USER",
        createdAt: new Date("2026-03-03T04:00:00.000Z"),
        banned: true,
        banExpires: new Date("2026-12-20T00:00:00.000Z"),
        erasedAt: null,
        expertProfile: { id: "ep-1", verificationStatus: "VERIFIED" },
        learnerProfile: null,
        erasureRequests: [],
        sessions: [{ updatedAt: new Date("2026-12-09T10:00:00.000Z") }],
      },
    ]);
    const body = userListPageSchema.parse(
      await (await call(new URLSearchParams())).json(),
    );
    expect(mockFindMany).toHaveBeenCalledTimes(1);
    const query = mockFindMany.mock.calls[0][0];
    expect(query.relationLoadStrategy).toBe("join");
    expect(query.select.sessions).toMatchObject({
      orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
      take: 1,
    });
    expect(body.users[0]).toMatchObject({
      expertProfileId: "ep-1",
      learnerProfileId: null,
      status: { state: "SUSPENDED", until: "2026-12-20T00:00:00.000Z" },
      verification: "VERIFIED",
      lastActiveAt: "2026-12-09T10:00:00.000Z",
    });
  });
});
