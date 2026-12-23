/**
 * @vitest-environment node
 */

/**
 * The fee schedule's worked example is priced by the functions checkout and
 * settlement use, never by a formula of its own, and the fee-schedules read
 * returns it for the rates in force.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("../../lib/auth-helpers", () => ({
  requireBackofficeSurface: async () => ({
    session: { user: { id: "admin-1", role: "ADMIN" } },
  }),
}));

const mockActive = vi.hoisted(() => vi.fn());
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    platformFeeSchedule: {
      findMany: async () => [],
      count: async () => 0,
      findFirst: () => mockActive(),
    },
    user: { findMany: async () => [] },
  },
}));

import { GET } from "../../app/api/admin/fee-schedules/route";
import {
  EXAMPLE_SESSION_PAISE,
  feeScheduleExample,
} from "../../lib/backoffice/fee-schedule-example";
import { feeSchedulePageSchema } from "../../lib/backoffice/people-list-schemas";
import prisma from "../../lib/prisma";
import { deriveCheckoutAmount } from "../../lib/payments/pricing/derive-checkout-amount";
import {
  planB2cPlatformFeePaise,
  platformFeePaise,
} from "../../lib/payments/pricing/platform-fee";

const RATES = { marketplaceBps: 1250, ownLinkBps: 333 };
const ENV_GSTIN = process.env.PLATFORM_GSTIN;

afterEach(() => {
  if (ENV_GSTIN === undefined) delete process.env.PLATFORM_GSTIN;
  else process.env.PLATFORM_GSTIN = ENV_GSTIN;
});

describe.each(["UNREGISTERED", "REGISTERED"] as const)(
  "the example while the platform is %s for GST",
  (gstRegime) => {
    it("takes its GST from checkout's own pricing of a ₹1,000 session bought in India", async () => {
      const example = await feeScheduleExample(RATES, gstRegime);
      const priced = await deriveCheckoutAmount({
        basePaise: EXAMPLE_SESSION_PAISE,
        gstRegime,
      });
      expect(example.sessionPaise).toBe(100_000);
      expect(example.gstPaise).toBe(priced.taxAmount);
      expect(example.gstPaise).toBe(gstRegime === "REGISTERED" ? 18_000 : 0);
    });

    it("takes each platform fee from the function settlement charges with, and leaves the expert the rest", async () => {
      const example = await feeScheduleExample(RATES, gstRegime);
      expect(example.marketplace).toEqual({
        platformFeePaise: platformFeePaise(100_000, 1250),
        expertReceivesPaise: 100_000 - platformFeePaise(100_000, 1250),
      });
      expect(example.ownLink).toEqual({
        platformFeePaise: platformFeePaise(100_000, 333),
        expertReceivesPaise: 100_000 - platformFeePaise(100_000, 333),
      });
      expect(example.marketplace.platformFeePaise).toBe(12_500);
    });
  },
);

it("the fee a payment is planned with is that same function's answer", async () => {
  const payment = {
    id: "pay-1",
    userId: "buyer-1",
    platformFeeBps: 1250,
    attributionSource: "MARKETPLACE" as const,
  };
  // 33,333 paise at 12.5% is 4,166.625: the fee rounds down, as settlement does.
  expect(
    await planB2cPlatformFeePaise(prisma, payment, "expert-1", 33_333),
  ).toBe(platformFeePaise(33_333, 1250));
  expect(platformFeePaise(33_333, 1250)).toBe(4_166);
});

describe("GET /api/admin/fee-schedules", () => {
  const get = () => GET(new NextRequest("http://test/api/admin/fee-schedules"));

  it("returns the example for the schedule in force, equal to the pricing functions' output", async () => {
    delete process.env.PLATFORM_GSTIN;
    mockActive.mockResolvedValue({ id: "sched-1", ...RATES });
    const res = await get();
    expect(res.status).toBe(200);
    const page = feeSchedulePageSchema.parse(await res.json());
    expect(page.active).toEqual(RATES);
    expect(page.example).toEqual(
      await feeScheduleExample(RATES, "UNREGISTERED"),
    );
  });

  it("returns the example at the fallback rate while no schedule is approved", async () => {
    delete process.env.PLATFORM_GSTIN;
    mockActive.mockResolvedValue(null);
    const page = feeSchedulePageSchema.parse(await (await get()).json());
    expect(page.example).toEqual(
      await feeScheduleExample(page.active, "UNREGISTERED"),
    );
  });

  it("still lists the schedules, with no example, while the GST setup cannot be priced", async () => {
    process.env.PLATFORM_GSTIN = "not-a-gstin";
    mockActive.mockResolvedValue({ id: "sched-1", ...RATES });
    const res = await get();
    expect(res.status).toBe(200);
    const page = feeSchedulePageSchema.parse(await res.json());
    expect(page.example).toBeNull();
    expect(page.active).toEqual(RATES);
  });
});
