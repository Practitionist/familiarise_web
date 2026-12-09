/**
 * @jest-environment node
 */

/**
 * The user directory's persona control sends what GET /api/admin/users
 * parses: the profile filter reaches the query, an unknown value is ignored.
 */

import { NextRequest } from "next/server";

const mockFindMany = jest.fn();
const mockCount = jest.fn();

jest.mock("@sentry/nextjs", () => ({ captureException: jest.fn() }));
jest.mock("../../lib/auth-helpers", () => ({
  requireBackofficeSurface: async () => ({ error: null }),
}));
jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    user: {
      findMany: (...args: unknown[]) => mockFindMany(...args),
      count: (...args: unknown[]) => mockCount(...args),
    },
  },
}));

import { GET } from "@/app/api/admin/users/route";
import {
  userListSearchParams,
  type UserPersonaFilter,
} from "@/lib/backoffice/people-list-schemas";

async function whereFor(params: URLSearchParams) {
  mockFindMany.mockResolvedValue([]);
  mockCount.mockResolvedValue(0);
  const res = await GET(
    new NextRequest(`https://x.test/api/admin/users?${params}`),
  );
  expect(res.status).toBe(200);
  return mockFindMany.mock.calls[0][0].where;
}

beforeEach(() => jest.clearAllMocks());

describe("persona filter contract", () => {
  it.each<[UserPersonaFilter, Record<string, unknown>]>([
    ["EXPERT", { expertProfile: { isNot: null } }],
    ["LEARNER", { learnerProfile: { isNot: null } }],
  ])("the control's %s reaches the profile filter", async (persona, filter) => {
    const params = userListSearchParams({
      page: 1,
      search: "",
      role: null,
      persona,
    });
    expect(params.get("persona")).toBe(persona);
    expect(await whereFor(params)).toEqual(filter);
  });

  it("sends no persona for Any, and the route ignores an unknown one", async () => {
    const any = userListSearchParams({
      page: 1,
      search: "",
      role: null,
      persona: null,
    });
    expect(any.has("persona")).toBe(false);
    expect(
      await whereFor(new URLSearchParams({ persona: "CONSULTANT" })),
    ).toEqual({});
  });
});
