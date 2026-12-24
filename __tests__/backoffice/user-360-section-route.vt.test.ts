/**
 * @vitest-environment node
 */

/**
 * GET /api/admin/users/[userId]/sections/[section]: whoever opens User 360
 * reads its tabs, the error lookup is an admin's, and an unknown section, a
 * junk id or a missing section answers 404.
 */

import { beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import type { BackofficeSurface } from "../../lib/auth/backoffice-permissions";

vi.mock("../../lib/observability/report", () => ({
  reportSentryError: vi.fn(),
}));

const mockViewer: { role: "ADMIN" | "STAFF" } = vi.hoisted(() => ({
  role: "ADMIN",
}));
const mockGate = vi.hoisted(() => vi.fn());
vi.mock("../../lib/auth-helpers", () => ({
  requireBackofficeSurface: async (surface: BackofficeSurface) => {
    mockGate(surface);
    return (
      await vi.importActual<
        typeof import("../../lib/auth/backoffice-permissions")
      >("../../lib/auth/backoffice-permissions")
    ).hasBackofficePermission(mockViewer.role, surface)
      ? { session: { user: { id: "op-1", role: mockViewer.role } } }
      : {
          error: (
            await vi.importActual<typeof import("next/server")>("next/server")
          ).NextResponse.json({ code: "FORBIDDEN" }, { status: 403 }),
        };
  },
}));

const mockRead = vi.hoisted(() => vi.fn());
vi.mock("../../lib/backoffice/user-360", () => ({
  readUser360Section: (...args: unknown[]) => mockRead(...args),
}));

import { GET } from "../../app/api/admin/users/[userId]/sections/[section]/route";
import { USER_360_SECTIONS } from "../../lib/backoffice/user-360-schemas";

const USER_ID = "0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";

const call = (section: string, userId = USER_ID) =>
  GET(
    new NextRequest(
      `http://test/api/admin/users/${userId}/sections/${section}`,
    ),
    {
      params: Promise.resolve({ userId, section }),
    },
  );

beforeEach(() => {
  vi.clearAllMocks();
  mockViewer.role = "ADMIN";
  mockRead.mockResolvedValue({ rows: [] });
});

it.each(USER_360_SECTIONS.filter((section) => section !== "errors"))(
  "%s asks for users.read and reads that section for either role",
  async (section) => {
    for (const role of ["ADMIN", "STAFF"] as const) {
      mockViewer.role = role;
      const res = await call(section);
      expect(res.status).toBe(200);
      expect(mockGate).toHaveBeenLastCalledWith("users.read");
      expect(mockRead).toHaveBeenLastCalledWith(USER_ID, section);
    }
  },
);

it("the error lookup is an admin's: staff are refused before anything is read", async () => {
  mockViewer.role = "STAFF";
  const refused = await call("errors");
  expect(mockGate).toHaveBeenLastCalledWith("users.moderate");
  expect(refused.status).toBe(403);
  expect(mockRead).not.toHaveBeenCalled();

  mockViewer.role = "ADMIN";
  mockRead.mockResolvedValue({ configured: true, issues: [] });
  expect((await call("errors")).status).toBe(200);
});

it("answers 404 for a section it does not have, without reading", async () => {
  expect((await call("notes")).status).toBe(404);
  expect(mockRead).not.toHaveBeenCalled();
});

it("answers 404 for text that is not a user id, never comparing it to the id column", async () => {
  expect((await call("bookings", "not an id")).status).toBe(404);
  expect(mockRead).not.toHaveBeenCalled();
});

it("answers 404 when the person has no such section, as a learner has no Expert tab", async () => {
  mockRead.mockResolvedValue(null);
  expect((await call("expert")).status).toBe(404);
});

it("answers 500 with the section's own words when the read fails", async () => {
  mockRead.mockRejectedValue(new Error("db down"));
  const res = await call("payments");
  expect(res.status).toBe(500);
  expect(await res.json()).toEqual({ error: "This section could not load." });
});
