/**
 * @vitest-environment node
 */

// A ban or suspension cancels the account's bookings after commit, which can
// refund them, so it waits out DEGRADED, OFFLINE and an unreadable phase before
// the decision commits; every other moderation action does not. The same actions
// need CANCEL typed, whatever the account has booked, and a sign-in from the last
// 15 minutes, as the Team page's suspension does.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../lib/observability/report", () => ({
  reportSentryError: vi.fn(),
}));
const mockRole = vi.hoisted(() => ({ current: "ADMIN" }));
/** When the operator last signed in; the step-up window is 15 minutes. */
const mockSignedInAt = vi.hoisted(() => ({ current: new Date() }));
vi.mock("../../lib/auth-helpers", () => ({
  isPrivileged: () => true,
  requireBackofficeSurface: async () => ({
    session: {
      user: { id: "op-1", role: mockRole.current },
      session: { createdAt: mockSignedInAt.current },
    },
  }),
}));

const mockPhase = vi.hoisted(() =>
  vi.fn<(...args: unknown[]) => Promise<string | null>>(),
);
vi.mock("../../lib/maintenance-cron", () => ({
  readMaintenancePhase: (...args: unknown[]) => mockPhase(...args),
}));

const mockTransaction = vi.hoisted(() => vi.fn());
const mockDb = vi.hoisted(() => ({
  // The lock on every admin who can sign in: the one acting is among them.
  $queryRaw: vi.fn(async () => [{ id: "op-1" }]),
  opsActionLog: {
    create: vi.fn(async function () {
      return { id: "ops-row" };
    }),
    updateMany: vi.fn(async function () {
      return { count: 1 };
    }),
  },
  moderationReport: {
    findUnique: vi.fn(async function () {
      return {
        id: "report-1",
        type: "PROFILE",
        reason: "OTHER",
        status: "PENDING",
        reportedById: "u-2",
        targetUserId: "u-target",
        reviewId: null,
        streamMessageId: null,
        review: null,
      };
    }),
    updateMany: vi.fn(async function () {
      return { count: 1 };
    }),
    findUniqueOrThrow: vi.fn(async function () {
      return {
        id: "report-1",
        status: "ACTION_TAKEN",
      };
    }),
  },
  moderationAction: {
    create: vi.fn(async function () {
      return { id: "act-1" };
    }),
  },
  user: {
    findUnique: vi.fn(async function () {
      return {
        id: "u-staff",
        role: "STAFF",
        email: "staff@example.test",
        banned: false,
        banExpires: null,
      };
    }),
    updateMany: vi.fn(async function () {
      return { count: 1 };
    }),
  },
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  get default() {
    return {
      ...mockDb,
      $transaction: async (run: (tx: typeof mockDb) => Promise<unknown>) => {
        mockTransaction();
        return run(mockDb);
      },
    };
  },
}));
vi.mock("../../lib/data/public-cache", () => ({
  purgeExpertSurfaces: vi.fn(),
  purgeReviewSurfaces: vi.fn(),
}));
vi.mock("../../lib/novu/stage-then-attempt", () => ({
  flushNotificationsAfter: vi.fn(),
}));
vi.mock("../../lib/api/after-safe", () => ({ scheduleAfter: vi.fn() }));
vi.mock("../../lib/moderation/side-effects", () => ({
  prepareModerationNotices: async () => ({}),
  applyTransactionalEffects: async () => ({}),
  applyBestEffortEffects: async (_input: unknown, t: unknown) => t,
  persistActionSideEffects: vi.fn(),
  restoreStreamAccess: vi.fn(),
}));

import { POST as reportAction } from "../../app/api/staff/moderation/reports/[reportId]/action/route";
import { PATCH as teamMember } from "../../app/api/admin/team/members/[userId]/route";

const moderate = (actionType: string, confirm: string | null = "CANCEL") =>
  reportAction(
    new NextRequest("http://test/door", {
      method: "POST",
      body: JSON.stringify({
        actionType,
        reason: "Repeated harassment in session chat",
        suspensionDays: 7,
        ...(confirm === null ? {} : { confirm }),
      }),
    }),
    { params: Promise.resolve({ reportId: "report-1" }) },
  );

const team = (
  action: "suspend" | "reactivate",
  confirm: string | null = "CANCEL",
) =>
  teamMember(
    new NextRequest("http://test/door", {
      method: "PATCH",
      body: JSON.stringify({
        action,
        reason: "Left the company this week",
        ...(action === "suspend" ? { suspensionDays: 30 } : {}),
        ...(confirm === null ? {} : { confirm }),
      }),
    }),
    { params: Promise.resolve({ userId: "u-staff" }) },
  );

beforeEach(() => {
  vi.clearAllMocks();
  mockRole.current = "ADMIN";
  mockSignedInAt.current = new Date();
  mockPhase.mockResolvedValue("OFF");
});

describe("moderation ban and suspension", () => {
  it.each([
    ["USER_BANNED", "DEGRADED", "MAINTENANCE"],
    ["USER_SUSPENDED", "DEGRADED", "MAINTENANCE"],
    ["USER_BANNED", null, "MAINTENANCE_STATE_UNREADABLE"],
    ["USER_SUSPENDED", null, "MAINTENANCE_STATE_UNREADABLE"],
  ])(
    "refuses %s with 503 before the decision commits when the phase is %s",
    async (actionType, phase, code) => {
      mockPhase.mockResolvedValue(phase);

      const res = await moderate(actionType);

      expect(res.status).toBe(503);
      expect((await res.json()).code).toBe(code);
      expect(mockTransaction).not.toHaveBeenCalled();
      expect(mockDb.moderationAction.create).not.toHaveBeenCalled();
    },
  );

  it("records a ban when the phase is OFF", async () => {
    const res = await moderate("USER_BANNED");

    expect(res.status).toBe(200);
    expect(mockDb.moderationAction.create).toHaveBeenCalledTimes(1);
  });

  it.each(["USER_BANNED", "USER_SUSPENDED", "PROFILE_UNVERIFIED"])(
    "refuses %s without the typed CANCEL before any audit row or transaction",
    async (actionType) => {
      for (const word of [null, "REFUND", "cancel"]) {
        const res = await moderate(actionType, word);
        expect(res.status).toBe(400);
        expect((await res.json()).code).toBe("CONFIRM_WORD_REQUIRED");
      }
      expect(mockTransaction).not.toHaveBeenCalled();
      expect(mockDb.opsActionLog.create).not.toHaveBeenCalled();
    },
  );

  describe("signed in over 15 minutes ago", () => {
    beforeEach(() => {
      mockSignedInAt.current = new Date(Date.now() - 20 * 60 * 1000);
    });

    it.each(["USER_BANNED", "USER_SUSPENDED"])(
      "refuses %s with REAUTH_REQUIRED before any audit row or transaction",
      async (actionType) => {
        const res = await moderate(actionType);

        expect(res.status).toBe(403);
        expect((await res.json()).code).toBe("REAUTH_REQUIRED");
        expect(mockTransaction).not.toHaveBeenCalled();
        expect(mockDb.opsActionLog.create).not.toHaveBeenCalled();
      },
    );

    it("refuses a Team suspension the same way", async () => {
      expect((await (await team("suspend")).json()).code).toBe(
        "REAUTH_REQUIRED",
      );
    });

    it.each(["WARNING_ISSUED", "NO_ACTION"])(
      "records %s, which bans nobody, with nothing new asked",
      async (actionType) => {
        expect((await moderate(actionType, null)).status).toBe(200);
      },
    );

    it("tells STAFF they may not ban, without asking them to sign in again", async () => {
      mockRole.current = "STAFF";
      const res = await moderate("USER_BANNED");
      expect((await res.json()).code).toBe("FORBIDDEN");
    });
  });

  it("answers a STAFF ban with 403, not the maintenance refusal", async () => {
    mockRole.current = "STAFF";
    mockPhase.mockResolvedValue("DEGRADED");

    const res = await moderate("USER_BANNED");

    expect(res.status).toBe(403);
    expect(mockPhase).not.toHaveBeenCalled();
  });

  it("records a warning in DEGRADED without reading the phase", async () => {
    mockPhase.mockResolvedValue("DEGRADED");

    const res = await moderate("WARNING_ISSUED", null);

    expect(res.status).toBe(200);
    expect(mockPhase).not.toHaveBeenCalled();
  });
});

describe("Team page suspension", () => {
  it.each([
    ["DEGRADED", "MAINTENANCE"],
    [null, "MAINTENANCE_STATE_UNREADABLE"],
  ])(
    "refuses a suspension with 503 before its transaction when the phase is %s",
    async (phase, code) => {
      mockPhase.mockResolvedValue(phase);

      const res = await team("suspend");

      expect(res.status).toBe(503);
      expect((await res.json()).code).toBe(code);
      expect(mockTransaction).not.toHaveBeenCalled();
    },
  );

  it("refuses a suspension without the typed CANCEL before its transaction", async () => {
    const res = await team("suspend", null);

    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("CONFIRM_WORD_REQUIRED");
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  it("reactivates in DEGRADED without reading the phase", async () => {
    mockPhase.mockResolvedValue("DEGRADED");
    mockDb.user.findUnique.mockResolvedValueOnce({
      id: "u-staff",
      role: "STAFF",
      email: "staff@example.test",
      banned: true,
      banExpires: null,
    });

    const res = await team("reactivate", null);

    expect(res.status).toBe(200);
    expect(mockDb.user.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { banned: false, banReason: null, banExpires: null },
      }),
    );
    expect(mockPhase).not.toHaveBeenCalled();
  });
});
