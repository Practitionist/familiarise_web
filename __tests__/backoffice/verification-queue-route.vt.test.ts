/**
 * @vitest-environment node
 */

/**
 * GET /api/admin/verification lists the pending set the Verification badge
 * counts unless a status is asked for, oldest submission first, and searches
 * the applicant's name and email.
 */

import { beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mockFindMany = vi.hoisted(() => vi.fn());
const mockCount = vi.hoisted(() => vi.fn());
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    expertProfileVerification: {
      findMany: (...a: unknown[]) => mockFindMany(...a),
      count: (...a: unknown[]) => mockCount(...a),
    },
  },
}));
const mockRequireSurface = vi.hoisted(() => vi.fn());
vi.mock("../../lib/auth-helpers", () => ({
  requireBackofficeSurface: (...a: unknown[]) => mockRequireSurface(...a),
}));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

import { GET } from "../../app/api/admin/verification/route";
import { verificationQueuePageSchema } from "../../lib/backoffice/people-list-schemas";
import { PENDING_CONSULTANT_VERIFICATION_WHERE } from "../../lib/backoffice/queue-predicates";

const list = (query = "") =>
  GET(new NextRequest(`http://test/api/admin/verification${query}`));

beforeEach(() => {
  vi.clearAllMocks();
  mockRequireSurface.mockResolvedValue({
    session: { user: { id: "staff-1", role: "STAFF" } },
  });
  mockFindMany.mockResolvedValue([]);
  mockCount.mockResolvedValue(0);
});

it("lists the badge's own pending set by default, oldest submission first", async () => {
  const res = await list();
  expect(res.status).toBe(200);
  expect(mockRequireSurface).toHaveBeenCalledWith("users.verify");
  const [args] = mockFindMany.mock.calls[0];
  expect(args.where).toBe(PENDING_CONSULTANT_VERIFICATION_WHERE);
  expect(args.orderBy).toEqual([{ submittedAt: "asc" }, { id: "asc" }]);
  expect(mockCount).toHaveBeenCalledWith({
    where: PENDING_CONSULTANT_VERIFICATION_WHERE,
  });
  expect(verificationQueuePageSchema.safeParse(await res.json()).success).toBe(
    true,
  );
});

it("lists another status when asked, in the same order", async () => {
  await list("?status=NEEDS_INFO");
  const [args] = mockFindMany.mock.calls[0];
  expect(args.where).toEqual({ status: "NEEDS_INFO" });
  expect(args.orderBy).toEqual([{ submittedAt: "asc" }, { id: "asc" }]);
});

it("searches the applicant's name and email inside the listed status", async () => {
  await list("?search=%20asha%20");
  const [args] = mockFindMany.mock.calls[0];
  expect(args.where).toEqual({
    ...PENDING_CONSULTANT_VERIFICATION_WHERE,
    expertProfile: {
      user: {
        OR: [
          { name: { contains: "asha", mode: "insensitive" } },
          { email: { contains: "asha", mode: "insensitive" } },
        ],
      },
    },
  });
  expect(mockCount).toHaveBeenCalledWith({ where: args.where });
});

it("reads the rows and their total in two statements, with no count per status", async () => {
  await list();
  expect(mockFindMany).toHaveBeenCalledTimes(1);
  expect(mockCount).toHaveBeenCalledTimes(1);
});
