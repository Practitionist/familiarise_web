/**
 * @vitest-environment node
 */

/**
 * requirePersonalProfileAccess: the owner passes and anyone but an operator is
 * sent back to /dashboard, both without a database read. An ADMIN or STAFF
 * passes for an hour after recording a reason, read in one statement, and is
 * otherwise sent to the person's page to give one.
 * What the statement matches: __tests__/db/backoffice/dashboard-view-record.db.test.ts.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const mockGetSession = vi.hoisted(() => vi.fn());
vi.mock("../../lib/auth-server", () => ({
  getSession: () => mockGetSession(),
}));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
  notFound: () => {
    throw new Error("NOT FOUND");
  },
}));
let mockAskedFor: string | null = vi.hoisted(() => null);
vi.mock("next/headers", () => ({
  headers: async () =>
    new Headers(mockAskedFor ? { "x-pathname": mockAskedFor } : {}),
}));
const mockQueryRaw = vi.hoisted(() => vi.fn());
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: { $queryRaw: (...args: unknown[]) => mockQueryRaw(...args) },
}));

import { requirePersonalProfileAccess } from "@/lib/auth/personal-dashboard-access";

function session(user: Record<string, unknown>) {
  mockGetSession.mockResolvedValue({ user: { id: "u1", ...user } });
}

const PROFILE = "0193a8b2-0000-7000-8000-0000000000c1";
const OWNER = "0193a8b2-0000-7000-8000-0000000000d1";
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);

beforeEach(() => {
  mockGetSession.mockReset();
  mockQueryRaw.mockReset();
  mockAskedFor = null;
});

describe("requirePersonalProfileAccess", () => {
  it("lets a learner open their own learner profile", async () => {
    session({ role: "LEARNER", learnerProfileId: "ce1" });
    await expect(
      requirePersonalProfileAccess("learner", "ce1"),
    ).resolves.toEqual({ userId: "u1", isInspecting: false });
  });

  it("lets an expert open their own expert profile", async () => {
    session({ role: "EXPERT", expertProfileId: "ca1" });
    await expect(
      requirePersonalProfileAccess("expert", "ca1"),
    ).resolves.toEqual({ userId: "u1", isInspecting: false });
  });

  it.each(["ADMIN", "STAFF"])(
    "lets %s inspect another profile on a reason recorded in the last hour",
    async (role) => {
      session({ role });
      const viewedAt = minutesAgo(59);
      mockQueryRaw.mockResolvedValue([{ ownerUserId: OWNER, viewedAt }]);
      await expect(
        requirePersonalProfileAccess("learner", PROFILE),
      ).resolves.toEqual({
        userId: "u1",
        isInspecting: true,
        viewEndsAt: new Date(viewedAt.getTime() + 60 * 60_000),
      });
      expect(mockQueryRaw).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    ["ADMIN", "none recorded", null, "admin"],
    ["STAFF", "none recorded", null, "staff"],
    ["STAFF", "an hour old", 60, "staff"],
  ] as const)(
    "sends %s to give a reason when it is %s",
    async (role, _state, age, tree) => {
      session({ role });
      mockQueryRaw.mockResolvedValue([
        { ownerUserId: OWNER, viewedAt: age ? minutesAgo(age) : null },
      ]);
      mockAskedFor = `/dashboard/expert/${PROFILE}/earnings?tab=payouts`;
      await expect(
        requirePersonalProfileAccess("expert", PROFILE),
      ).rejects.toThrow(
        `REDIRECT /dashboard/${tree}/users/${OWNER}?viewDashboard=expert&returnTo=${encodeURIComponent(mockAskedFor)}`,
      );
    },
  );

  it("sends no return path when the page asked for is not under that dashboard", async () => {
    session({ role: "STAFF" });
    mockQueryRaw.mockResolvedValue([{ ownerUserId: OWNER, viewedAt: null }]);
    mockAskedFor = "/dashboard/admin/home";
    await expect(
      requirePersonalProfileAccess("expert", PROFILE),
    ).rejects.toThrow(
      new Error(
        `REDIRECT /dashboard/staff/users/${OWNER}?viewDashboard=expert`,
      ),
    );
  });

  it("answers not found to an operator for a profile that does not exist", async () => {
    session({ role: "ADMIN" });
    mockQueryRaw.mockResolvedValue([]);
    await expect(
      requirePersonalProfileAccess("learner", PROFILE),
    ).rejects.toThrow("NOT FOUND");
  });

  it("reads nothing for an owner or a stranger", async () => {
    session({ role: "LEARNER", learnerProfileId: "ce1" });
    await requirePersonalProfileAccess("learner", "ce1");
    await requirePersonalProfileAccess("learner", "ce2").catch(() => undefined);
    expect(mockQueryRaw).not.toHaveBeenCalled();
  });

  it("does not mark an operator opening their own profile as inspecting", async () => {
    session({ role: "ADMIN", learnerProfileId: "ce1" });
    await expect(
      requirePersonalProfileAccess("learner", "ce1"),
    ).resolves.toEqual({ userId: "u1", isInspecting: false });
  });

  it("sends a non-owner back to the dashboard router", async () => {
    session({ role: "LEARNER", learnerProfileId: "ce1" });
    await expect(
      requirePersonalProfileAccess("learner", "ce2"),
    ).rejects.toThrow("REDIRECT /dashboard");
  });

  it("does not accept the other profile kind's id as ownership", async () => {
    session({ role: "EXPERT", expertProfileId: "ca1" });
    await expect(
      requirePersonalProfileAccess("learner", "ca1"),
    ).rejects.toThrow("REDIRECT /dashboard");
  });

  it("sends a signed-out visitor to sign-in", async () => {
    mockGetSession.mockResolvedValue(null);
    await expect(
      requirePersonalProfileAccess("learner", "ce1"),
    ).rejects.toThrow("REDIRECT /auth/signin");
  });

  it("refuses a banned session even for the owner", async () => {
    session({ role: "LEARNER", learnerProfileId: "ce1", banned: true });
    await expect(
      requirePersonalProfileAccess("learner", "ce1"),
    ).rejects.toThrow("REDIRECT /auth/signin");
  });
});
