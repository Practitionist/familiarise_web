/** @vitest-environment node */

import { beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mockFindMany = vi.hoisted(() => vi.fn());
const mockRequireOrgAccess = vi.hoisted(() => vi.fn());

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    orgDataExportJob: {
      findMany: (...args: unknown[]) => mockFindMany(...args),
    },
  },
}));

vi.mock("../../lib/auth-helpers", () => ({
  requireOrgAccess: (...args: unknown[]) => mockRequireOrgAccess(...args),
}));

vi.mock("../../lib/rate-limit", () => ({
  applyRateLimit: vi.fn(),
  orgDataExportLimiter: {},
}));

import { GET } from "../../app/api/organizations/[orgId]/data-exports/route";

beforeEach(() => {
  vi.clearAllMocks();
  mockRequireOrgAccess.mockResolvedValue({ member: { role: "OWNER" } });
  mockFindMany.mockResolvedValue([
    {
      id: "export-failed",
      kind: "PEOPLE",
      status: "FAILED",
      requestedByOrgMembershipId: "membership-1",
      fileSizeBytes: null,
      expiresAt: null,
      error: "PrismaClientKnownRequestError: secret table and stack details",
      createdAt: new Date("2026-10-26T00:00:00.000Z"),
      startedAt: null,
      completedAt: new Date("2026-10-26T00:00:00.000Z"),
    },
  ]);
});

it("replaces legacy raw failure details with the safe export message", async () => {
  const response = await GET(
    new NextRequest("https://app.test/api/organizations/org-1/data-exports"),
    {
      params: Promise.resolve({ orgId: "org-1" }),
    },
  );

  const body = await response.json();
  expect(body.data[0].error).toBe(
    "The data export could not be generated. Please retry or contact support.",
  );
  expect(JSON.stringify(body)).not.toContain("PrismaClientKnownRequestError");
  expect(mockFindMany.mock.calls[0][0].select.error).toBeUndefined();
});
