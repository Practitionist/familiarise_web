/**
 * @vitest-environment node
 */
import { describe, expect, it, vi } from "vitest";
import type { Prisma } from "@prisma/client";
import { HELD_TIER_WHERE, type QuotaUsage } from "@/lib/email/mail-tier";
import {
  quotaAlertText,
  quotaFromHeaders,
  quotaFromUsage,
  releaseReservedMail,
  usageResponseSchema,
} from "@/lib/email/sending-quota";

const at = (iso: string) => new Date(iso);
const now = at("2026-12-19T12:00:00Z");
const midnight = at("2026-12-20T00:00:00Z");
const monthEnd = at("2027-01-01T00:00:00Z");

describe("quotaFromHeaders", () => {
  it("reads the used counts, the day ending at 00:00 UTC, and changes nothing without the headers", () => {
    expect(
      quotaFromHeaders(
        { "x-resend-daily-quota": "42", "x-resend-monthly-quota": "900" },
        now,
      ),
    ).toEqual({
      read: false,
      daily: { used: 42, resetsAt: midnight },
      monthly: { used: 900 },
    });
    // A paid plan has no daily count.
    expect(quotaFromHeaders({ "x-resend-monthly-quota": "7" }, now)).toEqual({
      read: false,
      monthly: { used: 7 },
    });
    expect(quotaFromHeaders(null, now)).toBeNull();
    expect(quotaFromHeaders({ "x-resend-daily-quota": "n/a" }, now)).toBeNull();
  });
});

describe("quotaFromUsage", () => {
  it("takes used, limit and reset per window from Resend's usage answer; a paid plan's daily limit is null", () => {
    const usage = usageResponseSchema.parse({
      object: "usage",
      emails: {
        daily: {
          used: 3,
          limit: null,
          sent: 3,
          received: 0,
          resets_at: "2026-12-20T00:00:00.000Z",
        },
        monthly: {
          used: 41_000,
          limit: 50_000,
          sent: 41_000,
          received: 0,
          resets_at: "2027-01-01T00:00:00.000Z",
        },
      },
    });
    expect(quotaFromUsage(usage)).toEqual({
      read: true,
      daily: { used: 3, limit: null, resetsAt: midnight },
      monthly: { used: 41_000, limit: 50_000, resetsAt: monthEnd },
    });
  });
});

const usage = (dailyUsed: number, limit: number | null = 100): QuotaUsage => ({
  daily: { used: dailyUsed, limit, resetsAt: midnight },
  monthly: { used: 0, limit: 3_000, resetsAt: monthEnd },
});

describe("releaseReservedMail", () => {
  it("makes due again, in tier order, only the reserved mail of tiers with room", async () => {
    const updateMany = vi.fn(async function (
      _args: Prisma.EmailOutboxUpdateManyArgs,
    ) {
      return { count: 2 };
    });
    // 60 of 100: campaigns are still held; the rest has room.
    const released = await releaseReservedMail(
      { $queryRaw: async () => [], emailOutbox: { updateMany } },
      { usage: usage(60), stop: null },
      now,
    );
    expect(released).toBe(4);
    expect(updateMany.mock.calls.map(([args]) => args)).toEqual([
      {
        // With no stop left, mail a stop held goes too.
        where: {
          status: { in: ["PENDING", "RETRY"] },
          nextRetryAt: { gt: now },
          AND: [
            HELD_TIER_WHERE.REQUIRED,
            {
              OR: [
                { lastError: { startsWith: "reserved:" } },
                { lastError: { startsWith: "stopped:" } },
              ],
            },
          ],
        },
        data: { nextRetryAt: now },
      },
      {
        where: expect.objectContaining({
          AND: [HELD_TIER_WHERE.OPTIONAL, expect.anything()],
        }),
        data: { nextRetryAt: new Date(now.getTime() + 1_000) },
      },
    ]);
  });
});

describe("releaseReservedMail while a stop holds", () => {
  it("leaves mail the stop held where it is", async () => {
    const updateMany = vi.fn(async function (
      _args: Prisma.EmailOutboxUpdateManyArgs,
    ) {
      return { count: 0 };
    });
    await releaseReservedMail(
      { $queryRaw: async () => [], emailOutbox: { updateMany } },
      {
        usage: usage(10),
        stop: {
          reason: "DAILY_QUOTA",
          refusal: "daily_quota_exceeded",
          refusedAt: now,
          until: midnight,
          trialUntil: null,
        },
      },
      now,
    );
    for (const [args] of updateMany.mock.calls) {
      expect(JSON.stringify(args.where)).not.toContain("stopped:");
    }
  });
});

describe("quotaAlertText", () => {
  it("says the quota, which tiers are held and until when, and the stop when it started one", () => {
    expect(
      quotaAlertText(
        { usage: usage(50), stop: null, crossed: ["daily"], stopAlert: false },
        now,
      ),
    ).toBe(
      "Resend daily quota 50 of 100 used; held: campaign until 2026-12-20T00:00:00.000Z",
    );
    expect(
      quotaAlertText(
        {
          usage: usage(100),
          stop: {
            reason: "DAILY_QUOTA",
            refusal: "daily quota used: 100 of 100",
            refusedAt: now,
            until: midnight,
            trialUntil: null,
          },
          crossed: [],
          stopAlert: true,
        },
        now,
      ),
    ).toContain("sending stopped until 2026-12-20T00:00:00.000Z");
    expect(
      quotaAlertText(
        { usage: usage(60), stop: null, crossed: [], stopAlert: false },
        now,
      ),
    ).toBeNull();
  });
});
