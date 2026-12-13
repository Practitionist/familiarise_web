/**
 * The Tuesday the "When you get paid" section names is the batch that mints
 * the payout, on real Postgres: a READY ₹300 earning is dated to the next
 * batch window, and a batch slice run for that window mints its payout; a
 * READY ₹200 earning names no Tuesday, and the same slice mints nothing.
 */
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { seedConsultee, seedHost } from "./harness";

jest.mock("../../../lib/redis", () => ({
  ...jest.requireActual("../../../lib/redis"),
  acquireLock: jest.fn(async () => "tok"),
  releaseLock: jest.fn(async () => undefined),
  isMockRedis: jest.fn(() => false),
  checkRedisHealth: jest.fn(async () => true),
}));
jest.mock("../../../lib/feature-flags", () => ({
  ...jest.requireActual("../../../lib/feature-flags"),
  ENABLE_LIVE_PAYOUTS: true,
}));
jest.mock("../../../lib/payments/payouts/balance-preflight", () => ({
  __esModule: true,
  assertPayoutBalance: jest.fn(async () => ({ ok: true })),
}));

import { readEarningsSchedule } from "../../../lib/data/consultant-earnings-schedule";
import { deriveEarningsSchedule } from "../../../lib/dashboard/earnings-schedule";
import { nextPayoutBatchAt } from "../../../lib/dashboard/earnings-state";
import { createPayoutBatchSlice } from "../../../lib/payments/payouts/payout-service";

/** An expert with a verified default account and one READY earning of `sharePaise`. */
async function seedReadyEarning(sharePaise: number) {
  const host = await seedHost();
  const buyer = await seedConsultee();
  await prisma.payoutAccount.create({
    data: {
      expertProfileId: host.expertProfileId,
      provider: "RAZORPAY",
      accountType: "BANK_ACCOUNT",
      razorpayFundAccId: `fa_dbtier_${randomUUID()}`,
      isVerified: true,
      isDefault: true,
    },
  });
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
      expertProfileId: host.expertProfileId,
      paymentId: payment.id,
      grossAmountPaise: BigInt(gross),
      platformFeePaise: BigInt(10_000),
      expertSharePaise: BigInt(sharePaise),
      status: "READY",
      holdUntilAt: new Date(Date.now() - 60_000),
    },
  });
  return { expertProfileId: host.expertProfileId, earningId: earning.id };
}

async function scheduleLine(expertProfileId: string, now: Date) {
  const rows = await readEarningsSchedule(expertProfileId, now);
  const { groups } = deriveEarningsSchedule(
    { rows, livePayoutsEnabled: true },
    { now },
  );
  return groups[0].lines[0];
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
    "Goes out in a weekly payout once your available balance reaches ₹250.",
  );
  expect(line.expectedPayoutOn).toBeNull();

  await runWindow(nextPayoutBatchAt(now));
  expect(await prisma.expertPayout.count({ where: { expertProfileId } })).toBe(
    0,
  );
});
