/**
 * The Resend plan limits an admin sets on System health, against real
 * Postgres: which limit is in force (a current usage read, else the admin's,
 * else none), and the audited door that sets them, whose one statement holds
 * tiers or writes the stop at once and releases held mail in tier order.
 */
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { randomUUID } from "node:crypto";

const mockAuth = vi.hoisted(() => vi.fn());
vi.mock("../../lib/auth-helpers", () => ({
  requireBackofficeSurface: (...args: unknown[]) => mockAuth(...args),
}));
// The crossing's ops-chat line runs after the commit; these cases read the row.
vi.mock("../../lib/api/after-safe", () => ({ scheduleAfter: vi.fn() }));

import { NextRequest } from "next/server";
import prisma from "../../lib/prisma";
import { POST } from "../../app/api/admin/system-jobs/email-plan-limit/route";
import { heldTiers, READ_LIMIT_CURRENT_MS } from "../../lib/email/mail-tier";
import {
  recordQuotaUsage,
  type QuotaReading,
} from "../../lib/email/sending-quota";
import {
  passSendingGate,
  readSendingStop,
  recordSendingStop,
  RESEND_ACCOUNT,
  usageOf,
} from "../../lib/email/sending-stop";

const MINUTE = 60_000;
const NOW = new Date(Math.floor(Date.now() / MINUTE) * MINUTE);
const RESET = new Date(
  Date.UTC(NOW.getUTCFullYear(), NOW.getUTCMonth(), NOW.getUTCDate() + 1),
);
const MONTH_END = new Date(
  Date.UTC(NOW.getUTCFullYear(), NOW.getUTCMonth() + 1, 1),
);

let adminId = "";
beforeAll(async () => {
  const admin = await prisma.user.create({
    data: {
      name: "Plan Limit Admin",
      email: `${randomUUID()}@example.test`,
      emailVerified: true,
    },
    select: { id: true },
  });
  adminId = admin.id;
});
afterEach(() => prisma.emailSendingStop.deleteMany());

const session = (minutesAgo = 1) => ({
  user: { id: adminId, role: "ADMIN" },
  session: { createdAt: new Date(Date.now() - minutesAgo * MINUTE) },
});

const post = (body: unknown) =>
  POST(
    new NextRequest("http://localhost/api/admin/system-jobs/email-plan-limit", {
      method: "POST",
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({}) },
  );

const row = () =>
  prisma.emailSendingStop.findUniqueOrThrow({
    where: { provider: RESEND_ACCOUNT },
    select: {
      dailyUsed: true,
      dailyLimit: true,
      monthlyLimit: true,
      dailyReadLimit: true,
      monthlyReadLimit: true,
      usageReadAt: true,
      limitReason: true,
      limitUntil: true,
      monthlyCheckedAt: true,
      dailyPlanLimit: true,
      monthlyPlanLimit: true,
      limitsFromRead: true,
      planLimitSetAt: true,
      planLimitOpsActionId: true,
      dailyResetsAt: true,
      monthlyUsed: true,
      monthlyResetsAt: true,
    },
  });

const usageRead = (dailyLimit: number, monthlyLimit: number): QuotaReading => ({
  read: true,
  daily: { used: 10, limit: dailyLimit, resetsAt: RESET },
  monthly: { used: 10, limit: monthlyLimit, resetsAt: MONTH_END },
});
const adminSets = (daily: number | null, monthly: number | null) => ({
  read: false,
  plan: { daily, monthly, opsActionId: randomUUID() },
});
const headers = (used: number): QuotaReading => ({
  read: false,
  daily: { used, resetsAt: RESET },
});

describe("the limit in force", () => {
  // A current usage read wins; else the admin's; neither holds nothing.
  it.each<
    [string, () => Promise<void>, [number | null, number | null], boolean]
  >([
    [
      "a current read over the admin's",
      async () => {
        await recordQuotaUsage(prisma, usageRead(100, 3_000), NOW);
        await recordQuotaUsage(prisma, adminSets(200, 5_000), NOW);
      },
      [100, 3_000],
      true,
    ],
    [
      "the admin's once the read is a day old",
      async () => {
        const old = new Date(NOW.getTime() - READ_LIMIT_CURRENT_MS - MINUTE);
        await recordQuotaUsage(prisma, usageRead(100, 3_000), old);
        await recordQuotaUsage(prisma, adminSets(200, 5_000), NOW);
      },
      [200, 5_000],
      false,
    ],
    [
      "the admin's when Resend was never read",
      async () => {
        await recordQuotaUsage(prisma, adminSets(200, 5_000), NOW);
      },
      [200, 5_000],
      false,
    ],
    [
      "none when neither gives one",
      async () => {
        await recordQuotaUsage(prisma, headers(90), NOW);
      },
      [null, null],
      false,
    ],
  ])("is %s", async (_, given, [daily, monthly], fromRead) => {
    await given();
    const stored = await row();
    expect([stored.dailyLimit, stored.monthlyLimit]).toEqual([daily, monthly]);
    expect(stored.limitsFromRead).toBe(fromRead);
    // Ten used, or no limit at all: nothing is held in any case.
    expect(heldTiers(usageOf(asState(stored), NOW), NOW)).toEqual([]);
  });
});

describe("the limit in force at the gate", () => {
  it("stops applying Resend's limit a day after the last successful read, though nothing was recorded since", async () => {
    const old = new Date(NOW.getTime() - READ_LIMIT_CURRENT_MS - MINUTE);
    await recordQuotaUsage(
      prisma,
      {
        read: true,
        daily: { used: 99, limit: 100, resetsAt: RESET },
        monthly: { used: 99, limit: 3_000, resetsAt: MONTH_END },
      },
      old,
    );

    // No admin limit and no current read: no reserve holds required mail.
    expect(await passSendingGate(prisma, NOW, "REQUIRED")).toMatchObject({
      open: true,
    });
  });
});

describe("the plan-limit door", () => {
  beforeEach(() => void mockAuth.mockResolvedValue({ session: session() }));

  it("sets the limits for an admin with a fresh session and leaves one audit row with before and after", async () => {
    const res = await post({
      monthlyLimit: 3_000,
      dailyLimit: 100,
      reason: "Free plan at launch",
    });

    expect(res.status).toBe(200);
    const stored = await row();
    expect(stored).toMatchObject({
      dailyLimit: 100,
      monthlyLimit: 3_000,
      dailyPlanLimit: 100,
      monthlyPlanLimit: 3_000,
      limitsFromRead: false,
    });
    const audit = await prisma.opsActionLog.findUniqueOrThrow({
      where: { id: stored.planLimitOpsActionId ?? "" },
      select: {
        action: true,
        actorUserId: true,
        surface: true,
        reason: true,
        before: true,
        after: true,
      },
    });
    expect(audit).toEqual({
      action: "emailQuota.setPlanLimit",
      actorUserId: adminId,
      surface: "systemJobs.manage",
      reason: "Free plan at launch",
      before: { dailyPlanLimit: null, monthlyPlanLimit: null },
      after: {
        dailyPlanLimit: 100,
        monthlyPlanLimit: 3_000,
        inForce: { daily: 100, monthly: 3_000 },
      },
    });
  });

  it("refuses a stale session, a limit out of bounds and a missing reason, and writes nothing", async () => {
    mockAuth.mockResolvedValueOnce({ session: session(20) });
    const stale = await post({
      monthlyLimit: 3_000,
      reason: "Free plan",
    });
    const tooLow = await post({
      monthlyLimit: 99,
      reason: "Free plan",
    });
    const noReason = await post({ monthlyLimit: 3_000 });

    expect(stale.status).toBe(403);
    expect(await stale.json()).toMatchObject({ code: "REAUTH_REQUIRED" });
    expect([tooLow.status, noReason.status]).toEqual([400, 400]);
    expect(
      await prisma.emailSendingStop.findUnique({
        where: { provider: RESEND_ACCOUNT },
      }),
    ).toBeNull();
  });

  it("holds the tiers past their lines at once when lowered below usage, and writes the stop at 100%", async () => {
    await recordQuotaUsage(prisma, adminSets(1_000, 30_000), NOW);
    await recordQuotaUsage(prisma, headers(96), NOW);
    expect(heldTiers(usageOf(await row().then(asState), NOW), NOW)).toEqual([]);

    await post({
      monthlyLimit: 30_000,
      dailyLimit: 100,
      reason: "Back on Free",
    });

    expect(heldTiers(usageOf(await row().then(asState), NOW), NOW)).toEqual([
      "REQUIRED",
      "OPTIONAL",
      "CAMPAIGN",
    ]);
    expect(await passSendingGate(prisma, NOW, "REQUIRED")).toMatchObject({
      open: false,
      reserve: { tier: "REQUIRED", used: 96, limit: 100 },
    });
    expect(await passSendingGate(prisma, NOW, "SIGN_IN")).toMatchObject({
      open: true,
    });
    expect(await readSendingStop(prisma)).toBeNull();

    await post({ monthlyLimit: 30_000, dailyLimit: 96, reason: "Exact plan" });

    expect(await readSendingStop(prisma)).toMatchObject({
      reason: "DAILY_QUOTA",
      until: RESET,
      refusal: "daily quota used: 96 of 96",
    });
  });

  it("lifts a stop the plan limit wrote once a higher limit is set, and releases the mail it held before the old reset", async () => {
    await recordQuotaUsage(prisma, adminSets(1_000, 30_000), NOW);
    await recordQuotaUsage(prisma, headers(96), NOW);
    await post({ monthlyLimit: 30_000, dailyLimit: 96, reason: "Exact plan" });
    expect(await readSendingStop(prisma)).toMatchObject({ until: RESET });
    const held = await prisma.emailOutbox.create({
      data: {
        recipient: `held@plan-${randomUUID()}.test`,
        subject: "held",
        htmlBody: "<p>hi</p>",
        emailType: "PAYMENT_SUCCESS",
        status: "PENDING",
        nextRetryAt: RESET,
        lastError: "stopped:daily_quota: not sent while sending is stopped",
      },
      select: { id: true },
    });

    await post({ monthlyLimit: 30_000, dailyLimit: 1_000, reason: "Upgraded" });

    expect(await readSendingStop(prisma)).toBeNull();
    expect(await passSendingGate(prisma, NOW, "SIGN_IN")).toMatchObject({
      open: true,
    });
    expect(await passSendingGate(prisma, NOW, "REQUIRED")).toMatchObject({
      open: true,
    });
    const after = await prisma.emailOutbox.findUniqueOrThrow({
      where: { id: held.id },
      select: { nextRetryAt: true },
    });
    expect(after.nextRetryAt?.getTime()).toBeLessThan(RESET.getTime());
  });

  it("never lifts a stop Resend's refusal wrote, whatever limit is set", async () => {
    await recordQuotaUsage(prisma, adminSets(100, 3_000), NOW);
    await prisma.$transaction((tx) =>
      recordSendingStop(tx, {
        reason: "DAILY_QUOTA",
        refusal: "daily_quota_exceeded: reached",
        refusedAt: NOW,
        until: RESET,
      }),
    );

    await post({ monthlyLimit: 30_000, dailyLimit: 1_000, reason: "Upgraded" });

    expect(await readSendingStop(prisma)).toMatchObject({
      reason: "DAILY_QUOTA",
      until: RESET,
      refusal: "daily_quota_exceeded: reached",
    });
  });

  it("releases held mail in tier order when raised", async () => {
    const domain = `plan-${randomUUID()}.test`;
    await recordQuotaUsage(prisma, adminSets(100, 30_000), NOW);
    await recordQuotaUsage(prisma, headers(96), NOW);
    const held = async (
      name: string,
      emailType: string,
      lastError: string,
      offsetMs: number,
      deliveryCategory: "APPOINTMENTS" | null = null,
    ) =>
      (
        await prisma.emailOutbox.create({
          data: {
            recipient: `${name}@${domain}`,
            subject: name,
            htmlBody: "<p>hi</p>",
            emailType,
            deliveryCategory,
            status: "PENDING",
            nextRetryAt: new Date(RESET.getTime() + offsetMs),
            lastError,
          },
          select: { id: true },
        })
      ).id;
    const ids = [
      await held(
        "campaign",
        "NEWSLETTER_BROADCAST",
        "reserved:campaign: x",
        2_000,
      ),
      await held(
        "optional",
        "APPOINTMENT_BOOKED",
        "reserved:optional: x",
        1_000,
        "APPOINTMENTS",
      ),
      await held("required", "PAYMENT_SUCCESS", "reserved:required: x", 0),
    ];

    const res = await post({
      monthlyLimit: 30_000,
      dailyLimit: 1_000,
      reason: "Upgraded the day",
    });

    const { released } = (await res.json()) as { released: number };
    expect(released).toBeGreaterThanOrEqual(3);
    const due = await prisma.emailOutbox.findMany({
      where: { id: { in: ids } },
      orderBy: [{ nextRetryAt: "asc" }, { id: "asc" }],
      select: { subject: true, nextRetryAt: true },
    });
    expect(due.map((r) => r.subject)).toEqual([
      "required",
      "optional",
      "campaign",
    ]);
    for (const r of due) {
      expect(r.nextRetryAt?.getTime()).toBeLessThan(RESET.getTime());
    }
  });
});

function asState(stored: Awaited<ReturnType<typeof row>>) {
  return {
    ...stored,
    reason: null,
    refusal: null,
    refusedAt: null,
    until: null,
    trialUntil: null,
  };
}
