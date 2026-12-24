/**
 * The Tuesday the "When you get paid" section names is the batch that mints
 * the payout, on real Postgres: a READY ₹300 earning is dated to the next
 * batch window, and a batch slice run for that window mints its payout; a
 * READY ₹200 earning names no Tuesday, and the same slice mints nothing; nor
 * does it while payouts are stopped or the expert is paused. Under a cap per
 * payout each earning names the window whose payout takes it.
 */
import { expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { seedConsultee, seedHost } from "./harness";

vi.mock("../../../lib/redis", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/redis")>(
    "../../../lib/redis",
  )),
  acquireLock: vi.fn(async () => "tok"),
  releaseLock: vi.fn(async () => undefined),
  isMockRedis: vi.fn(() => false),
  checkRedisHealth: vi.fn(async () => true),
}));
vi.mock("../../../lib/feature-flags", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/feature-flags")>(
    "../../../lib/feature-flags",
  )),
  ENABLE_LIVE_PAYOUTS: true,
}));
vi.mock("../../../lib/payments/payouts/balance-preflight", () => ({
  __esModule: true,
  assertPayoutBalance: vi.fn(async function () {
    return { ok: true };
  }),
}));

import { readEarningsSchedule } from "../../../lib/data/consultant-earnings-schedule";
import { buildConsultantEarningsPayload } from "../../../lib/data/consultant-earnings-analytics";
import { deriveEarningsSchedule } from "../../../lib/dashboard/earnings-schedule";
import {
  batchPayoutTimes,
  isPayoutBlocked,
  nextPayoutBatchAt,
} from "../../../lib/dashboard/earnings-state";
import { createPayoutBatchSlice } from "../../../lib/payments/payouts/payout-service";

const PAUSED_ROW = "Payouts are paused at the moment.";

/** An expert with a default account, verified unless `isVerified` is false. */
async function seedExpert(isVerified = true) {
  const host = await seedHost();
  await prisma.payoutAccount.create({
    data: {
      expertProfileId: host.expertProfileId,
      provider: "RAZORPAY",
      accountType: "BANK_ACCOUNT",
      razorpayFundAccId: `fa_dbtier_${randomUUID()}`,
      isVerified,
      // A verified account has passed its name check.
      nameCheck: isVerified ? "MATCHED" : null,
      isDefault: true,
    },
  });
  return host.expertProfileId;
}

/** One READY earning of `sharePaise` on its own card payment. */
async function addReadyEarning(expertProfileId: string, sharePaise: number) {
  const buyer = await seedConsultee();
  const gross = sharePaise + 10_000;
  const payment = await prisma.payment.create({
    data: {
      amountPaise: BigInt(gross),
      originalAmountPaise: BigInt(gross),
      paymentMethod: "CARD",
      paymentIntent: `order_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "SUCCEEDED",
      userId: buyer.userId,
      isMockPayment: true,
      legs: { create: [{ source: "CARD", amountPaise: BigInt(gross) }] },
      expiresAt: null,
    },
  });
  const earning = await prisma.expertEarnings.create({
    data: {
      expertProfileId,
      paymentId: payment.id,
      grossAmountPaise: BigInt(gross),
      platformFeePaise: BigInt(10_000),
      expertSharePaise: BigInt(sharePaise),
      status: "READY",
      holdUntilAt: new Date(Date.now() - 60_000),
    },
  });
  return earning.id;
}

async function seedReadyEarning(sharePaise: number) {
  const expertProfileId = await seedExpert();
  const earningId = await addReadyEarning(expertProfileId, sharePaise);
  return { expertProfileId, earningId };
}

/** The schedule as the page derives it, from the two reads the page makes. */
async function pageSchedule(expertProfileId: string, now: Date) {
  const rows = await readEarningsSchedule(expertProfileId, now);
  const earnings = await buildConsultantEarningsPayload(expertProfileId);
  return deriveEarningsSchedule(
    { rows, livePayoutsEnabled: true },
    {
      now,
      batchPayoutsCreatedAt: batchPayoutTimes(earnings.payouts),
      payoutBlocked: isPayoutBlocked(earnings.eligibility.reason),
      payoutsPaused: earnings.payoutsPaused,
      perPayoutCapPaise: earnings.perPayoutCapPaise,
    },
  );
}

/** The available line as the page derives it. */
async function scheduleLine(expertProfileId: string, now: Date) {
  const { groups } = await pageSchedule(expertProfileId, now);
  return groups.flatMap((g) => g.lines).find((l) => l.state === "AVAILABLE")!;
}

/** One slice of the window starting at `windowStart`, as the ticker runs it. */
const runWindow = (windowStart: Date) =>
  createPayoutBatchSlice({ limit: 1_000, windowStart });

it("the named Tuesday is the batch that mints the payout", async () => {
  const now = new Date();
  const { expertProfileId, earningId } = await seedReadyEarning(30_000);
  const line = await scheduleLine(expertProfileId, now);
  expect(line.state).toBe("AVAILABLE");
  expect(line.expectedPayoutOn).toEqual(nextPayoutBatchAt(now));

  await runWindow(line.expectedPayoutOn!);
  const payout = await prisma.expertPayout.findFirstOrThrow({
    where: { expertProfileId, isInstant: false },
    select: { id: true, amountPaise: true },
  });
  expect(payout.amountPaise).toBe(30_000);
  expect(
    await prisma.expertEarnings.findUniqueOrThrow({
      where: { id: earningId },
      select: { status: true, payoutId: true },
    }),
  ).toEqual({ status: "BATCHED", payoutId: payout.id });
});

it("below ₹250 the page names no Tuesday and the batch mints nothing", async () => {
  const now = new Date();
  const { expertProfileId } = await seedReadyEarning(20_000);
  const line = await scheduleLine(expertProfileId, now);
  expect(line.line).toBe(
    "Goes into a weekly payout once your available balance reaches ₹250.",
  );
  expect(line.expectedPayoutOn).toBeNull();

  await runWindow(nextPayoutBatchAt(now));
  expect(await prisma.expertPayout.count({ where: { expertProfileId } })).toBe(
    0,
  );
});

it("a window that minted the expert's payout takes no more, and the page names the next Tuesday", async () => {
  const realNow = new Date();
  // The window that opened most recently, and half an hour into it.
  let window = nextPayoutBatchAt(realNow);
  if (window > realNow) window = new Date(window.getTime() - 7 * 86_400_000);
  const inWindow = new Date(window.getTime() + 30 * 60_000);
  const expertProfileId = await seedExpert();
  await addReadyEarning(expertProfileId, 30_000);
  await runWindow(window);
  expect(await prisma.expertPayout.count({ where: { expertProfileId } })).toBe(
    1,
  );

  // ₹500 more becomes available while that window is still running.
  await addReadyEarning(expertProfileId, 50_000);
  const line = await scheduleLine(expertProfileId, inWindow);
  expect(line.expectedPayoutOn).toEqual(
    new Date(window.getTime() + 7 * 86_400_000),
  );

  await runWindow(window);
  expect(await prisma.expertPayout.count({ where: { expertProfileId } })).toBe(
    1,
  );
});

it("with no verified payout account the page names no Tuesday and the batch mints nothing", async () => {
  const now = new Date();
  const expertProfileId = await seedExpert(false);
  await addReadyEarning(expertProfileId, 30_000);
  const line = await scheduleLine(expertProfileId, now);
  expect(line.line).toBe(
    "Goes into a weekly payout once payouts on your account are active.",
  );
  expect(line.expectedPayoutOn).toBeNull();

  await runWindow(nextPayoutBatchAt(now));
  expect(await prisma.expertPayout.count({ where: { expertProfileId } })).toBe(
    0,
  );
});

it("the page dates only what the batch takes: an owed refund keeps an earning out of both", async () => {
  const now = new Date();
  const expertProfileId = await seedExpert();
  const owedId = await addReadyEarning(expertProfileId, 30_000);
  const clearId = await addReadyEarning(expertProfileId, 30_000);
  const { paymentId } = await prisma.expertEarnings.findUniqueOrThrow({
    where: { id: owedId },
    select: { paymentId: true },
  });
  await prisma.payment.update({
    where: { id: paymentId },
    data: {
      refundOwedKey: `dbtier-owed:${paymentId}`,
      refundOwedPaise: BigInt(5_000),
      refundOwedReason: "database tier",
      refundOwedAt: new Date(),
    },
  });
  const { groups } = await pageSchedule(expertProfileId, now);
  const lines = groups.flatMap((g) => g.lines);
  const dated = lines.filter((l) => l.expectedPayoutOn !== null);
  expect(dated.map((l) => [l.amountPaise, l.expectedPayoutOn])).toEqual([
    [30_000, nextPayoutBatchAt(now)],
  ]);
  expect(lines.map((l) => l.line)).toContain(
    "Goes into a weekly payout once this booking's refund or payment review is settled.",
  );

  await runWindow(nextPayoutBatchAt(now));
  const batched = await prisma.expertEarnings.findMany({
    where: { expertProfileId, status: "BATCHED" },
    select: { id: true },
  });
  expect(batched.map((e) => e.id)).toEqual([clearId]);
});

it("while the expert is paused, or payouts are stopped, the page names no day and the batch mints nothing", async () => {
  const now = new Date();
  const window = nextPayoutBatchAt(now);
  const paused = await seedReadyEarning(30_000);
  await prisma.expertProfile.update({
    where: { id: paused.expertProfileId },
    data: { payoutsPausedAt: now },
  });
  const pausedLine = await scheduleLine(paused.expertProfileId, now);
  expect([pausedLine.line, pausedLine.expectedPayoutOn]).toEqual([
    PAUSED_ROW,
    null,
  ]);
  await runWindow(window);
  expect(
    await prisma.expertPayout.count({
      where: { expertProfileId: paused.expertProfileId },
    }),
  ).toBe(0);

  const stopped = await seedReadyEarning(30_000);
  await prisma.platformPayoutConfig.deleteMany();
  await prisma.platformPayoutConfig.create({
    data: {
      id: "singleton",
      payoutsStopped: true,
      autoApproveLimitPaise: 0,
      perPayoutCapPaise: null,
      platformDailyCapPaise: null,
      expertDailyCapPaise: null,
    },
  });
  try {
    const stoppedLine = await scheduleLine(stopped.expertProfileId, now);
    expect([stoppedLine.line, stoppedLine.expectedPayoutOn]).toEqual([
      PAUSED_ROW,
      null,
    ]);
    await runWindow(window);
    expect(
      await prisma.expertPayout.count({
        where: { expertProfileId: stopped.expertProfileId },
      }),
    ).toBe(0);
  } finally {
    await prisma.platformPayoutConfig.deleteMany();
  }
});

it("under the cap per payout each earning names the window whose payout takes it, oldest first", async () => {
  const now = new Date();
  const window = nextPayoutBatchAt(now);
  const nextWindow = new Date(window.getTime() + 7 * 86_400_000);
  await prisma.platformPayoutConfig.deleteMany();
  await prisma.platformPayoutConfig.create({
    data: {
      id: "singleton",
      payoutsStopped: false,
      autoApproveLimitPaise: 0,
      perPayoutCapPaise: 500_000,
      platformDailyCapPaise: null,
      expertDailyCapPaise: null,
    },
  });
  try {
    // ₹3,000, ₹2,000 and ₹3,000, oldest first, under a ₹5,000 cap.
    const expertProfileId = await seedExpert();
    const ids: string[] = [];
    for (const share of [300_000, 200_000, 300_000]) {
      ids.push(await addReadyEarning(expertProfileId, share));
    }
    const { groups } = await pageSchedule(expertProfileId, now);
    expect(
      groups
        .flatMap((g) => g.lines)
        .map((l) => [l.amountPaise, l.expectedPayoutOn?.getTime()])
        .sort((a, b) => Number(a[1]) - Number(b[1])),
    ).toEqual([
      [500_000, window.getTime()],
      [300_000, nextWindow.getTime()],
    ]);

    const takenBy = async () =>
      (
        await prisma.expertEarnings.findMany({
          where: { id: { in: ids } },
          select: { id: true, payout: { select: { amountPaise: true } } },
        })
      )
        .sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id))
        .map((e) => e.payout?.amountPaise ?? null);
    await runWindow(window);
    expect(await takenBy()).toEqual([500_000, 500_000, null]);
    await runWindow(nextWindow);
    expect(await takenBy()).toEqual([500_000, 500_000, 300_000]);
  } finally {
    await prisma.platformPayoutConfig.deleteMany();
  }
});

it("above the cap the earnings read names what Tuesday's payout takes, as the mint takes it", async () => {
  const now = new Date();
  await prisma.platformPayoutConfig.deleteMany();
  await prisma.platformPayoutConfig.create({
    data: {
      id: "singleton",
      payoutsStopped: false,
      autoApproveLimitPaise: 0,
      perPayoutCapPaise: 500_000,
      platformDailyCapPaise: null,
      expertDailyCapPaise: null,
    },
  });
  try {
    // ₹3,000, ₹1,500 and ₹1,000, oldest first: ₹5,500 under a ₹5,000 cap.
    const above = await seedExpert();
    for (const share of [300_000, 150_000, 100_000]) {
      await addReadyEarning(above, share);
    }
    const read = await buildConsultantEarningsPayload(above);
    expect([read.eligibility.readyAmount, read.nextBatchTakesPaise]).toEqual([
      550_000, 450_000,
    ]);
    // ₹3,000 and ₹2,000: the payout takes all of it.
    const atCap = await seedExpert();
    for (const share of [300_000, 200_000]) {
      await addReadyEarning(atCap, share);
    }
    expect(
      (await buildConsultantEarningsPayload(atCap)).nextBatchTakesPaise,
    ).toBeNull();

    await runWindow(nextPayoutBatchAt(now));
    const minted = await prisma.expertPayout.findFirstOrThrow({
      where: { expertProfileId: above },
      select: { amountPaise: true },
    });
    expect(minted.amountPaise).toBe(450_000);
  } finally {
    await prisma.platformPayoutConfig.deleteMany();
  }
});
