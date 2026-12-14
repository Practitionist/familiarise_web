/**
 * @jest-environment node
 *
 * Stored JSON keeps the spelling rows already carry: the audit before and after
 * images, the org audit details and the ledger finding details name the
 * expert foreign keys `consultantProfileId` and `consultantEarningsId`, though the
 * Prisma fields are `expertProfileId` and `expertEarningsId`.
 */

import { NextRequest, NextResponse } from "next/server";

jest.mock("@sentry/nextjs", () => ({ captureException: jest.fn() }));
jest.mock("../../lib/api/after-safe", () => ({ scheduleAfter: jest.fn() }));
jest.mock("../../lib/data/public-cache", () => ({
  purgePlanSurfaces: jest.fn(),
}));

// schemas/plans pulls an ESM-only profanity list in through utils/contentValidation.
jest.mock("../../utils/contentValidation", () => ({
  __esModule: true,
  hasDuplicates: () => false,
  containsGibberish: () => false,
  containsProfanity: () => false,
  isProfanityFree: () => true,
  isMeaningfulText: () => true,
  validateSensibleContent: () => true,
  cleanProfanity: (text: string) => text,
}));

jest.mock("../../lib/auth-helpers", () => ({
  requireBackofficeSurface: jest.fn(async () => ({
    session: { user: { id: "admin_1", role: "ADMIN" } },
  })),
  requireOrgAccess: jest.fn(async () => ({
    session: { user: { id: "u_1" } },
    member: { id: "m_1" },
    org: { id: "org_1" },
  })),
}));

const mockTx = {
  $executeRaw: jest.fn().mockResolvedValue(1),
  referralProgramConfig: { findUnique: jest.fn() },
  expertProfile: { findUnique: jest.fn(), findFirst: jest.fn() },
  referral: { findFirst: jest.fn(), findUnique: jest.fn() },
  expertFeeWaiver: {
    count: jest.fn(),
    create: jest.fn(),
    findUnique: jest.fn(),
    upsert: jest.fn(),
  },
  webinarPlan: { create: jest.fn() },
  webinar: { create: jest.fn() },
  orgAuditLog: { create: jest.fn() },
  opsActionLog: { create: jest.fn() },
};
jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    orgMembership: { findFirst: jest.fn() },
    $transaction: (fn: (tx: typeof mockTx) => unknown) => fn(mockTx),
  },
}));

import prisma from "../../lib/prisma";
import { POST as foundingGrant } from "../../app/api/admin/referrals/founding-waivers/route";
import { POST as waiverMutate } from "../../app/api/admin/referrals/waivers/route";
import { POST as catalogCreate } from "../../app/api/organizations/[orgId]/catalog/route";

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
  jest.clearAllMocks();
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

  it("stores the founding grant's after image under consultantProfileId", async () => {
    mockTx.expertProfile.findUnique.mockResolvedValue({
      id: "cp_1",
      verificationStatus: "VERIFIED",
    });
    mockTx.expertFeeWaiver.count.mockResolvedValue(12);
    mockTx.expertFeeWaiver.create.mockImplementation(
      async ({ data }: { data: Record<string, unknown> }) => ({
        id: "w_1",
        ...data,
      }),
    );
    const res = await post(
      foundingGrant,
      "/api/admin/referrals/founding-waivers",
      { expertProfileId: "cp_1", reason: "Founding cohort, first 30 approved" },
    );
    expect(res.status).toBe(201);
    const { after } = loggedImages();
    expect(after).toMatchObject({ consultantProfileId: "cp_1" });
    expect(after).not.toHaveProperty("expertProfileId");
  });

  it("stores a waiver grant's before and after images under consultantProfileId", async () => {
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
    expect(before).toMatchObject({ consultantProfileId: "cp_1" });
    expect(after).toMatchObject({ consultantProfileId: "cp_1" });
    expect(before).not.toHaveProperty("expertProfileId");
    expect(after).not.toHaveProperty("expertProfileId");
  });
});

describe("the org catalog audit details", () => {
  it("stores the named expert under consultantProfileId", async () => {
    (prisma.orgMembership.findFirst as jest.Mock).mockResolvedValue({
      id: "mem_1",
      expertProfile: { user: { timezone: "Asia/Kolkata" } },
    });
    mockTx.webinarPlan.create.mockResolvedValue({
      id: "plan_1",
      title: "Systems design clinic",
      pricePaise: BigInt(150000),
    });
    mockTx.webinar.create.mockResolvedValue({ id: "web_1" });
    const res = await post(
      catalogCreate,
      "/api/organizations/org_1/catalog",
      {
        kind: "WEBINAR",
        title: "Systems design clinic",
        description:
          "A working session on designing resilient services for growing teams.",
        pricePaise: 150000,
        expertProfileId: "cp_1",
      },
      { orgId: "org_1" },
    );
    expect(res.status).toBe(201);
    const { details } = mockTx.orgAuditLog.create.mock.calls[0][0].data;
    expect(details).toMatchObject({
      planId: "plan_1",
      consultantProfileId: "cp_1",
    });
    expect(details).not.toHaveProperty("expertProfileId");
  });
});
