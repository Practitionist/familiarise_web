/**
 * @vitest-environment node
 *
 * Founding-expert fee waiver: the sidecar invariants, the ADMIN grant door
 * (auth, cap, duplicate, unverified expert, success) and capture-time consumption.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { NextRequest, NextResponse } from "next/server";

import {
  hasBackofficePermission,
  type BackofficeSurface,
} from "../../lib/auth/backoffice-permissions";
import { parseSidecarObjects } from "../../scripts/db/sidecar-objects";

vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../lib/api/after-safe", () => ({ scheduleAfter: vi.fn() }));

let currentUser: { id: string; role: "ADMIN" | "STAFF" } | null = vi.hoisted(
  () => null,
);
vi.mock("../../lib/auth-helpers", () => ({
  requireBackofficeSurface: vi.fn(async (surface: BackofficeSurface) => {
    if (!currentUser) {
      return {
        error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
      };
    }
    if (!hasBackofficePermission(currentUser.role, surface)) {
      return {
        error: NextResponse.json({ error: "Forbidden" }, { status: 403 }),
      };
    }
    return { session: { user: currentUser } };
  }),
}));

const mockTx = vi.hoisted(() => ({
  $executeRaw: vi.fn().mockResolvedValue(1),
  referralProgramConfig: { findUnique: vi.fn() },
  expertProfile: { findUnique: vi.fn() },
  expertFeeWaiver: { count: vi.fn(), create: vi.fn() },
  opsActionLog: { create: vi.fn() },
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    expertFeeWaiver: { findMany: vi.fn() },
    referralProgramConfig: { findUnique: vi.fn() },
    $transaction: (fn: (tx: typeof mockTx) => unknown) => fn(mockTx),
  },
}));

import type { Tx } from "@/lib/prisma";
import {
  consumeFeeWaiver,
  settleB2cPlatformFeePaise,
} from "@/lib/payments/pricing/platform-fee";
import { POST as grant } from "../../app/api/admin/referrals/founding-waivers/route";

const route = { params: Promise.resolve({}) };
const post = (body: Record<string, unknown>) =>
  grant(
    new NextRequest("http://localhost/api/admin/referrals/founding-waivers", {
      method: "POST",
      body: JSON.stringify(body),
    }),
    route,
  );
const validBody = {
  expertProfileId: "cp_1",
  reason: "Founding cohort, first 30 approved",
};
const config = {
  foundingWaiverSessions: 3,
  foundingWaiverDays: 90,
  foundingExpertCap: 30,
  version: 4,
};

describe("founding waiver sidecar", () => {
  it("ties the reason to a null referral and allows one founding waiver per expert", () => {
    const sql = fs.readFileSync(
      path.join(process.cwd(), "prisma/sql/check-constraints.sql"),
      "utf8",
    );
    const { constraints, indexes } = parseSidecarObjects(sql);
    expect(constraints).toContain(
      "consultant_fee_waiver_referral_matches_reason",
    );
    expect(indexes).toContain("consultant_fee_waiver_one_founding_key");
    expect(sql).toContain(
      `CHECK (("reason" = 'FOUNDING_EXPERT') = ("referralId" IS NULL))`,
    );
    expect(sql).toMatch(
      /ON "ExpertFeeWaiver" \("expertProfileId"\)\s+WHERE "reason" = 'FOUNDING_EXPERT'/,
    );
  });
});

describe("POST /api/admin/referrals/founding-waivers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    currentUser = { id: "admin_1", role: "ADMIN" };
    mockTx.referralProgramConfig.findUnique.mockResolvedValue(config);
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
    mockTx.opsActionLog.create.mockResolvedValue({ id: "ops_1" });
  });

  it("refuses anonymous callers and STAFF", async () => {
    currentUser = null;
    expect((await post(validBody)).status).toBe(401);
    currentUser = { id: "staff_1", role: "STAFF" };
    expect((await post(validBody)).status).toBe(403);
    expect(mockTx.expertFeeWaiver.create).not.toHaveBeenCalled();
  });

  it("grants count and expiry from config under the config row lock and audits it", async () => {
    const before = Date.now();
    const res = await post(validBody);
    expect(res.status).toBe(201);
    expect(mockTx.$executeRaw).toHaveBeenCalledTimes(1);
    const [lock] = mockTx.$executeRaw.mock.invocationCallOrder;
    const [counted] = mockTx.expertFeeWaiver.count.mock.invocationCallOrder;
    const [created] = mockTx.expertFeeWaiver.create.mock.invocationCallOrder;
    expect(lock).toBeLessThan(counted);
    expect(counted).toBeLessThan(created);
    const { data } = mockTx.expertFeeWaiver.create.mock.calls[0][0];
    expect(data).toMatchObject({
      expertProfileId: "cp_1",
      reason: "FOUNDING_EXPERT",
      sessionsRemaining: 3,
      referralId: null,
    });
    const expiry = (data.expiresAt as Date).getTime() - before;
    expect(expiry).toBeGreaterThanOrEqual(90 * 86_400_000);
    expect(expiry).toBeLessThan(90 * 86_400_000 + 60_000);
    expect(await res.json()).toMatchObject({ granted: 13, cap: 30 });
    expect(mockTx.opsActionLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: "referrals.founding-waiver.grant",
        targetKind: "ConsultantFeeWaiver",
        targetId: "w_1",
        reason: validBody.reason,
      }),
      select: { id: true },
    });
  });

  it("refuses once the cap is reached", async () => {
    mockTx.expertFeeWaiver.count.mockResolvedValue(30);
    const res = await post(validBody);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      code: "FOUNDING_CAP_REACHED",
      granted: 30,
      cap: 30,
    });
    expect(mockTx.expertFeeWaiver.create).not.toHaveBeenCalled();
  });

  it("maps the one-per-expert unique violation to a typed 409", async () => {
    mockTx.expertFeeWaiver.create.mockRejectedValue(
      Object.assign(new Error("Unique constraint failed"), { code: "P2002" }),
    );
    const res = await post(validBody);
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("FOUNDING_WAIVER_EXISTS");
    expect(mockTx.opsActionLog.create).not.toHaveBeenCalled();
  });

  it("refuses an expert who is not verified", async () => {
    mockTx.expertProfile.findUnique.mockResolvedValue({
      id: "cp_1",
      verificationStatus: "UNDER_REVIEW",
    });
    const res = await post(validBody);
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("CONSULTANT_NOT_VERIFIED");
    expect(mockTx.expertFeeWaiver.create).not.toHaveBeenCalled();
  });
});

describe("founding waiver consumption", () => {
  type Row = {
    id: string;
    expertProfileId: string;
    reason: string;
    sessionsRemaining: number;
    expiresAt: Date;
  };
  const NOW = new Date("2026-11-11T00:00:00Z");
  const day = (n: number) => new Date(NOW.getTime() + n * 86_400_000);

  type Where = {
    id?: string;
    expertProfileId?: string;
    sessionsRemaining?: { gt: number };
    expiresAt?: { gt: Date };
  };
  /** Only the predicates the query names, so a dropped filter lets the wrong row through. */
  const matches = (r: Row, w: Where) =>
    (w.id === undefined || r.id === w.id) &&
    (w.expertProfileId === undefined ||
      r.expertProfileId === w.expertProfileId) &&
    (w.sessionsRemaining === undefined ||
      r.sessionsRemaining > w.sessionsRemaining.gt) &&
    (w.expiresAt === undefined || r.expiresAt > w.expiresAt.gt);

  /** Interprets the waiver query's where and orderBy the way Postgres would. */
  const txWith = (rows: Row[], payment: Record<string, unknown>) => {
    const updateMany = vi.fn(async ({ where }: { where: Where }) => {
      const hits = rows.filter((r) => matches(r, where));
      for (const r of hits) r.sessionsRemaining -= 1;
      return { count: hits.length };
    });
    const findFirst = vi.fn(
      async (q: { where: Where; orderBy?: { expiresAt?: "asc" | "desc" } }) => {
        const hits = rows.filter((r) => matches(r, q.where));
        const dir = q.orderBy?.expiresAt;
        if (dir) {
          const sign = dir === "asc" ? 1 : -1;
          hits.sort(
            (a, b) => sign * (a.expiresAt.getTime() - b.expiresAt.getTime()),
          );
        }
        return hits[0] ? { id: hits[0].id } : null;
      },
    );
    const db = {
      expertFeeWaiver: { findFirst, updateMany },
      payment: {
        findUnique: async () => ({
          amountPaise: 118_000,
          originalAmountPaise: 100_000,
          taxAmountPaise: 18_000,
          discountCodeId: null,
          welcomeDiscountPaise: null,
          legs: [],
          ...payment,
        }),
        updateMany: async () => ({ count: 1 }),
      },
      expertCustomerRelationship: { findUnique: async () => null },
      platformFeeSchedule: { findFirst: async () => null },
    };
    return { tx: db as unknown as Tx, findFirst, updateMany };
  };

  it("spends this expert's live waiver that expires first, founding or referral", async () => {
    const waiver = (
      id: string,
      consultantProfileId: string,
      sessionsRemaining: number,
      expiresInDays: number,
    ): Row => ({
      id,
      expertProfileId: consultantProfileId,
      reason: id === "w_founding" ? "FOUNDING_EXPERT" : "REFERRED_EXPERT",
      sessionsRemaining,
      expiresAt: day(expiresInDays),
    });
    // Each decoy wins only if one predicate or the expiry order is dropped.
    const rows: Row[] = [
      waiver("w_other_expert", "cp_2", 3, 10),
      waiver("w_expired", "cp_1", 5, -1),
      waiver("w_exhausted", "cp_1", 0, 5),
      waiver("w_ref", "cp_1", 3, 60),
      waiver("w_founding", "cp_1", 1, 30),
    ];
    const { tx } = txWith(rows, {});
    expect(await consumeFeeWaiver(tx, "cp_1", "pay_1", NOW)).toBe(true);
    expect(await consumeFeeWaiver(tx, "cp_1", "pay_2", NOW)).toBe(true);
    expect(
      Object.fromEntries(rows.map((r) => [r.id, r.sessionsRemaining])),
    ).toEqual({
      w_other_expert: 3,
      w_expired: 5,
      w_exhausted: 0,
      w_ref: 2,
      w_founding: 0,
    });
  });

  it("never spends a founding waiver on an order that carries promo", async () => {
    const rows: Row[] = [
      {
        id: "w_founding",
        expertProfileId: "cp_1",
        reason: "FOUNDING_EXPERT",
        sessionsRemaining: 3,
        expiresAt: day(30),
      },
    ];
    const { tx, updateMany } = txWith(rows, { welcomeDiscountPaise: 10_000 });
    expect(await consumeFeeWaiver(tx, "cp_1", "pay_1", NOW)).toBe(false);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("leaves waivers untouched where the settle disallows them", async () => {
    const rows: Row[] = [
      {
        id: "w_founding",
        expertProfileId: "cp_1",
        reason: "FOUNDING_EXPERT",
        sessionsRemaining: 3,
        expiresAt: day(30),
      },
    ];
    const { tx, findFirst } = txWith(rows, {});
    const fee = await settleB2cPlatformFeePaise(
      tx,
      {
        id: "pay_1",
        userId: "buyer",
        platformFeeBps: 2000,
        attributionSource: "MARKETPLACE",
      },
      "cp_1",
      100_000,
      { allowWaiver: false },
    );
    expect(fee).toBe(20_000);
    expect(findFirst).not.toHaveBeenCalled();
  });
});
