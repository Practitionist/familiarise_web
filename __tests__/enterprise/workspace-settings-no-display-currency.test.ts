/**
 * @vitest-environment node
 */

/**
 * The workspace settings PATCH carries no display currency: settlement is
 * INR only, so a body that still sends `currencyDisplayCode` is refused.
 */

import { beforeEach, expect, it, vi } from "vitest";
const mockProfileUpdate = vi.hoisted(() => vi.fn());

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    orgWorkspaceProfile: {
      update: (...args: unknown[]) => mockProfileUpdate(...args),
    },
  },
}));
vi.mock("../../lib/auth-helpers", () => ({
  requireApiAuth: async () => ({
    session: { user: { id: "u1", orgWorkspaceProfileId: "ows1" } },
  }),
}));
vi.mock("../../lib/data/org-workspace", () => ({
  getWorkspaceSettings: vi.fn(),
}));

import { NextRequest } from "next/server";
import { PATCH } from "@/app/api/org-workspace/[orgWorkspaceId]/settings/route";

function patch(body: unknown) {
  return PATCH(
    new NextRequest("http://localhost/api/org-workspace/ows1/settings", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ orgWorkspaceId: "ows1" }) },
  );
}

beforeEach(() => {
  mockProfileUpdate.mockReset();
  mockProfileUpdate.mockResolvedValue({
    id: "ows1",
    defaultLandingOrganizationId: null,
    locale: "en-IN",
    updatedAt: new Date("2026-12-09T00:00:00Z"),
  });
});

it("refuses a body that sends currencyDisplayCode and writes nothing", async () => {
  const res = await patch({ currencyDisplayCode: "USD" });
  expect(res.status).toBe(400);
  expect(mockProfileUpdate).not.toHaveBeenCalled();
});

it("a locale PATCH neither writes nor selects a display currency", async () => {
  const res = await patch({ locale: "en-IN" });
  expect(res.status).toBe(200);
  const args = mockProfileUpdate.mock.calls[0][0];
  expect(args.data).toEqual({ locale: "en-IN" });
  expect(Object.keys(args.select)).not.toContain("currencyDisplayCode");
});
