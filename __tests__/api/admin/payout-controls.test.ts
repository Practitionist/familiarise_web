/**
 * @vitest-environment node
 */

/**
 * The payout-control doors: staff read and change nothing; an admin changes the
 * controls with a reason and one ops log row; the brakes (stop, pause) need no
 * fresh sign-in and every loosening door does; the PATCH body is parsed by the
 * door's own schema; one active admin can use every door.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlatformRole } from "@prisma/client";
import type { BackofficeSurface } from "../../../lib/auth/backoffice-permissions";
const mockAuthRole = vi.hoisted(() => ({ role: "ADMIN" as PlatformRole }));
const mockFresh = vi.hoisted(() => ({ fresh: true }));
const mockConfig = vi.hoisted(() => ({
  row: null as Record<string, unknown> | null,
}));
const mockOps = vi.hoisted(() => vi.fn());
const mockProfile = vi.hoisted(() => ({
  payoutsPausedAt: null as Date | null,
  exists: true,
}));
const mockPayout = vi.hoisted(() => ({
  status: "APPROVED",
  dailyCapBypassedBy: null as string | null,
}));

vi.mock("../../../lib/prisma", () => {
  const tx = {
    platformPayoutConfig: {
      findUnique: async () => mockConfig.row,
      upsert: async ({
        create,
        update,
      }: {
        create: Record<string, unknown>;
        update: Record<string, unknown>;
      }) => {
        mockConfig.row = mockConfig.row
          ? { ...mockConfig.row, ...update }
          : { ...create, updatedAt: new Date(0) };
        return mockConfig.row;
      },
      create: async ({ data }: { data: Record<string, unknown> }) => {
        mockConfig.row = { ...data, updatedAt: new Date(0) };
        return mockConfig.row;
      },
      // Stop's precheck stores the starting values when no row exists.
      createMany: async ({ data }: { data: Record<string, unknown>[] }) => {
        if (mockConfig.row) return { count: 0 };
        mockConfig.row = { ...data[0], updatedAt: new Date(0) };
        return { count: 1 };
      },
      updateMany: async ({
        where,
        data,
      }: {
        where: { payoutsStopped: boolean };
        data: Record<string, unknown>;
      }) => {
        if (mockConfig.row?.payoutsStopped !== where.payoutsStopped) {
          return { count: 0 };
        }
        mockConfig.row = { ...mockConfig.row, ...data };
        return { count: 1 };
      },
    },
    expertProfile: {
      findUnique: async () =>
        mockProfile.exists
          ? { id: "p", payoutsPausedAt: mockProfile.payoutsPausedAt }
          : null,
      findMany: async () => [],
      updateMany: async ({
        data,
      }: {
        data: { payoutsPausedAt: Date | null };
      }) => {
        if (!mockProfile.exists) return { count: 0 };
        const pausing = data.payoutsPausedAt !== null;
        if (pausing === (mockProfile.payoutsPausedAt !== null)) {
          return { count: 0 };
        }
        mockProfile.payoutsPausedAt = data.payoutsPausedAt;
        return { count: 1 };
      },
    },
    expertPayout: {
      count: async () => 1,
      aggregate: async () => ({ _sum: { amountPaise: 0 } }),
      findMany: async () => [],
      findUnique: async () => ({
        status: mockPayout.status,
        expertProfileId: "p",
        amountPaise: 100_000,
        dailyCapBypassedBy: mockPayout.dailyCapBypassedBy,
      }),
      updateMany: async ({
        data,
      }: {
        data: { dailyCapBypassedBy: string };
      }) => {
        if (mockPayout.status !== "APPROVED" || mockPayout.dailyCapBypassedBy) {
          return { count: 0 };
        }
        mockPayout.dailyCapBypassedBy = data.dailyCapBypassedBy;
        return { count: 1 };
      },
    },
    organizationPayout: { findMany: async () => [] },
    opsActionLog: {
      create: async (args: { data: Record<string, unknown> }) => {
        mockOps(args.data);
        return { id: "ops-1" };
      },
    },
    // Stop's send-start lock.
    $executeRaw: async () => 0,
  };
  return {
    __esModule: true,
    default: { ...tx, $transaction: (fn: (t: typeof tx) => unknown) => fn(tx) },
  };
});

vi.mock("../../../lib/auth-helpers", async () => {
  const { NextResponse } =
    await vi.importActual<typeof import("next/server")>("next/server");
  const { hasBackofficePermission } = await vi.importActual<
    typeof import("../../../lib/auth/backoffice-permissions")
  >("../../../lib/auth/backoffice-permissions");
  return {
    requireBackofficeSurface: async (surface: BackofficeSurface) =>
      hasBackofficePermission(mockAuthRole.role, surface)
        ? {
            session: {
              session: { createdAt: new Date() },
              user: { id: "admin-1", role: mockAuthRole.role },
            },
          }
        : {
            error: NextResponse.json(
              { error: "Forbidden", code: "FORBIDDEN" },
              { status: 403 },
            ),
          },
  };
});
vi.mock("../../../lib/auth/step-up", async () => {
  const { NextResponse } =
    await vi.importActual<typeof import("next/server")>("next/server");
  return {
    requireFreshSession: () =>
      mockFresh.fresh
        ? null
        : NextResponse.json(
            { error: "Sign in again", code: "REAUTH_REQUIRED" },
            { status: 403 },
          ),
  };
});
vi.mock("../../../lib/observability/report", () => ({
  reportSentryError: vi.fn(),
}));
vi.mock("../../../lib/api/after-safe", () => ({ scheduleAfter: vi.fn() }));

import { NextRequest } from "next/server";
import { GET, PATCH } from "../../../app/api/admin/payout-controls/route";
import { POST as stop } from "../../../app/api/admin/payout-controls/stop/route";
import { POST as resume } from "../../../app/api/admin/payout-controls/resume/route";
import { POST as pause } from "../../../app/api/admin/payout-controls/experts/[expertProfileId]/pause/route";
import { POST as expertResume } from "../../../app/api/admin/payout-controls/experts/[expertProfileId]/resume/route";
import { POST as bypass } from "../../../app/api/admin/payout-controls/payouts/[payoutId]/bypass-daily-caps/route";
import { GET as held } from "../../../app/api/admin/payout-controls/held/route";

const ID = "0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d";
const REASON = "owner asked for the friendly-experts stage";
const call = (
  door: (
    req: NextRequest,
    ctx: { params: Promise<unknown> },
  ) => Promise<Response>,
  body: unknown,
  params: Record<string, string> = {},
  method = "POST",
) =>
  door(
    new NextRequest("http://localhost/api/admin/payout-controls", {
      method,
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve(params) },
  );

const DOORS = {
  patch: () =>
    call(
      PATCH,
      { autoApproveLimitPaise: 250_000, reason: REASON },
      {},
      "PATCH",
    ),
  stop: () => call(stop, { reason: REASON }),
  resume: () => call(resume, { reason: REASON }),
  pause: () => call(pause, { reason: REASON }, { expertProfileId: ID }),
  expertResume: () =>
    call(expertResume, { reason: REASON }, { expertProfileId: ID }),
  bypass: () => call(bypass, { reason: REASON }, { payoutId: ID }),
};

beforeEach(() => {
  mockAuthRole.role = "ADMIN";
  mockFresh.fresh = true;
  mockConfig.row = null;
  mockProfile.payoutsPausedAt = null;
  mockProfile.exists = true;
  mockPayout.status = "APPROVED";
  mockPayout.dailyCapBypassedBy = null;
  mockOps.mockClear();
});

describe("who may use the doors", () => {
  it.each(Object.keys(DOORS))("STAFF is refused %s", async (name) => {
    mockAuthRole.role = "STAFF";
    const res = await DOORS[name as keyof typeof DOORS]();
    expect(res.status).toBe(403);
    expect(mockOps).not.toHaveBeenCalled();
  });

  it("STAFF reads the controls, the pause state and the held payouts", async () => {
    mockAuthRole.role = "STAFF";
    const controls = await GET();
    expect(controls.status).toBe(200);
    expect(await controls.json()).toMatchObject({
      controls: {
        payoutsStopped: false,
        autoApproveLimitPaise: 0,
        perPayoutCapPaise: 500_000,
        platformDailyCapPaise: 2_500_000,
        expertDailyCapPaise: 1_000_000,
        stored: false,
      },
      pausedExperts: [],
    });
    const list = await held(
      new NextRequest(
        "http://localhost/api/admin/payout-controls/held?limit=10",
      ),
    );
    expect(list.status).toBe(200);
    expect(await list.json()).toEqual({ payouts: [], nextCursor: null });
  });

  it.each(["patch", "resume", "expertResume", "bypass"])(
    "%s needs a fresh sign-in",
    async (name) => {
      mockFresh.fresh = false;
      mockConfig.row = { payoutsStopped: true, autoApproveLimitPaise: 0 };
      mockProfile.payoutsPausedAt = new Date();
      const res = await DOORS[name as keyof typeof DOORS]();
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: "REAUTH_REQUIRED" });
    },
  );

  it.each(["stop", "pause"])(
    "%s works without a fresh sign-in, so the brake is never slowed",
    async (name) => {
      mockFresh.fresh = false;
      const res = await DOORS[name as keyof typeof DOORS]();
      expect(res.status).toBe(200);
    },
  );
});

describe("each door writes one ops log row", () => {
  it.each([
    ["patch", "payoutControls.update", "PlatformPayoutConfig"],
    ["stop", "payoutControls.stop", "PlatformPayoutConfig"],
    ["pause", "payouts.expertPause", "ExpertProfile"],
    ["bypass", "payouts.dailyCapBypass", "ConsultantPayout"],
  ])("%s logs %s", async (name, action, targetKind) => {
    const res = await DOORS[name as keyof typeof DOORS]();
    expect(res.status).toBe(200);
    expect(mockOps).toHaveBeenCalledTimes(1);
    expect(mockOps.mock.calls[0][0]).toMatchObject({
      action,
      targetKind,
      reason: REASON,
      actorUserId: "admin-1",
    });
  });

  it("resume and expert resume log their own actions", async () => {
    await DOORS.stop();
    await DOORS.pause();
    mockOps.mockClear();
    expect((await DOORS.resume()).status).toBe(200);
    expect((await DOORS.expertResume()).status).toBe(200);
    expect(mockOps.mock.calls.map(([row]) => row.action)).toEqual([
      "payoutControls.resume",
      "payouts.expertResume",
    ]);
  });
});

describe("refusals", () => {
  it("an empty patch is a 400 and writes nothing", async () => {
    const res = await call(PATCH, { reason: REASON }, {}, "PATCH");
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "EMPTY_PATCH" });
    expect(mockOps).not.toHaveBeenCalled();
  });

  it("a second stop is a 409", async () => {
    expect((await DOORS.stop()).status).toBe(200);
    const again = await DOORS.stop();
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ code: "ALREADY_STOPPED" });
  });

  it("a limit above the cap per payout is a 409 the administrator can read", async () => {
    const res = await call(
      PATCH,
      { autoApproveLimitPaise: 600_000, reason: REASON },
      {},
      "PATCH",
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      code: "CONTROLS_INVALID",
      error: "The automatic-approval limit cannot be above the cap per payout.",
    });
  });

  it("a second bypass of one payout is a 409", async () => {
    expect((await DOORS.bypass()).status).toBe(200);
    const again = await DOORS.bypass();
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ code: "ALREADY_BYPASSED" });
  });

  it("a malformed expert id is a 400", async () => {
    const res = await call(pause, { reason: REASON }, { expertProfileId: "x" });
    expect(res.status).toBe(400);
  });
});

describe("what the controls send, as the PATCH door parses it", () => {
  it("NULL switches a cap off and the stored row keeps the other starting values", async () => {
    const res = await call(
      PATCH,
      { perPayoutCapPaise: null, platformDailyCapPaise: null, reason: REASON },
      {},
      "PATCH",
    );
    expect(res.status).toBe(200);
    expect(mockConfig.row).toMatchObject({
      payoutsStopped: false,
      autoApproveLimitPaise: 0,
      perPayoutCapPaise: null,
      platformDailyCapPaise: null,
      expertDailyCapPaise: 1_000_000,
    });
  });

  it.each([
    ["the stop switch, which has its own doors", { payoutsStopped: true }],
    ["a cap below ₹250", { expertDailyCapPaise: 10_000 }],
    ["rupees instead of whole paise", { autoApproveLimitPaise: 2_500.5 }],
  ])("refuses %s", async (_name, body) => {
    const res = await call(PATCH, { ...body, reason: REASON }, {}, "PATCH");
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "INVALID_BODY" });
  });
});
