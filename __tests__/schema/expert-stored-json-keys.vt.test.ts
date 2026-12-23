/**
 * @vitest-environment node
 *
 * The audit before and after images name the expert by the same key as the Prisma
 * field, `expertProfileId`. The org audit details are pinned by
 * `__tests__/db/enterprise/org-creates-event-offering.db.test.ts`.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";

vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../lib/api/after-safe", () => ({ scheduleAfter: vi.fn() }));

vi.mock("../../lib/auth-helpers", () => ({
  requireBackofficeSurface: vi.fn(async function () {
    return {
      session: { user: { id: "admin_1", role: "ADMIN" } },
    };
  }),
}));

const mockTx = vi.hoisted(() => ({
  $executeRaw: vi.fn().mockResolvedValue(1),
  referralProgramConfig: { findUnique: vi.fn() },
  expertProfile: { findUnique: vi.fn(), findFirst: vi.fn() },
  referral: { findFirst: vi.fn(), findUnique: vi.fn() },
  expertFeeWaiver: {
    count: vi.fn(),
    create: vi.fn(),
    findUnique: vi.fn(),
    upsert: vi.fn(),
  },
  opsActionLog: { create: vi.fn() },
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: (fn: (tx: typeof mockTx) => unknown) => fn(mockTx),
  },
}));

import { POST as foundingGrant } from "../../app/api/admin/referrals/founding-waivers/route";
import { POST as waiverMutate } from "../../app/api/admin/referrals/waivers/route";

const post = (
  handler: (req: NextRequest, ctx: never) => Promise<NextResponse>,
  url: string,
  body: Record<string, unknown>,
  params: Record<string, string> = {},
) =>
  handler(
    new NextRequest(`http://localhost${url}`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve(params) } as never,
  );

const loggedImages = () => {
  const { data } = mockTx.opsActionLog.create.mock.calls[0][0];
  return { before: data.before, after: data.after };
};

beforeEach(() => {
  vi.clearAllMocks();
  mockTx.opsActionLog.create.mockResolvedValue({ id: "ops_1" });
  mockTx.referralProgramConfig.findUnique.mockResolvedValue({
    foundingWaiverSessions: 3,
    foundingWaiverDays: 90,
    foundingExpertCap: 30,
    expertWaiverSessions: 3,
    expertWaiverDays: 90,
    version: 4,
  });
});

describe("the fee-waiver doors' audit images", () => {
  const waiverRow = (sessionsRemaining: number) => ({
    id: "w_1",
    expertProfileId: "cp_1",
    referralId: "ref_1",
    reason: "REFERRED_EXPERT",
    sessionsRemaining,
    expiresAt: new Date("2027-03-01T00:00:00Z"),
  });

  it("stores the founding grant's after image under expertProfileId", async () => {
    mockTx.expertProfile.findUnique.mockResolvedValue({
      id: "cp_1",
      verificationStatus: "VERIFIED",
    });
    mockTx.expertFeeWaiver.count.mockResolvedValue(12);
    mockTx.expertFeeWaiver.create.mockImplementation(async function ({
      data,
    }: {
      data: Record<string, unknown>;
    }) {
      return {
        id: "w_1",
        ...data,
      };
    });
    const res = await post(
      foundingGrant,
      "/api/admin/referrals/founding-waivers",
      { expertProfileId: "cp_1", reason: "Founding cohort, first 30 approved" },
    );
    expect(res.status).toBe(201);
    const { after } = loggedImages();
    expect(after).toMatchObject({ expertProfileId: "cp_1" });
    expect(after).not.toHaveProperty("consultantProfileId");
  });

  it("stores a waiver grant's before and after images under expertProfileId", async () => {
    mockTx.expertProfile.findFirst.mockResolvedValue({
      id: "cp_1",
      userId: "u_9",
    });
    mockTx.referral.findFirst.mockResolvedValue({ id: "ref_1" });
    mockTx.expertFeeWaiver.findUnique.mockResolvedValue(waiverRow(1));
    mockTx.expertFeeWaiver.upsert.mockResolvedValue(waiverRow(3));
    const res = await post(waiverMutate, "/api/admin/referrals/waivers", {
      action: "GRANT",
      consultantUserId: "cp_1",
      waiverReason: "REFERRED_EXPERT",
      reason: "Referral vested, grant the waiver",
    });
    expect(res.status).toBe(200);
    const { before, after } = loggedImages();
    expect(before).toMatchObject({ expertProfileId: "cp_1" });
    expect(after).toMatchObject({ expertProfileId: "cp_1" });
    expect(before).not.toHaveProperty("consultantProfileId");
    expect(after).not.toHaveProperty("consultantProfileId");
  });
});
