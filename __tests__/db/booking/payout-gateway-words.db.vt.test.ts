/**
 * A PROCESSING expert payout read through each of the expert's readers on real
 * Postgres (the schedule, the Payouts list, the payout page): each reads
 * RazorpayX's stored status, and none says "Sent to your bank" before RazorpayX
 * reports processing or processed. The earnings read keeps its statement count.
 */
import { expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import type { GatewayPayoutStatus } from "@prisma/client";
import prisma from "../../../lib/prisma";
import { seedEarning } from "./harness-earning-reversal";

vi.mock("../../../lib/redis", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/redis")>(
    "../../../lib/redis",
  )),
  isMockRedis: vi.fn(() => false),
  checkRedisHealth: vi.fn(async () => true),
}));
vi.mock("../../../lib/feature-flags", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/feature-flags")>(
    "../../../lib/feature-flags",
  )),
  ENABLE_LIVE_PAYOUTS: true,
}));

import { readEarningsSchedule } from "../../../lib/data/consultant-earnings-schedule";
import { buildConsultantEarningsPayload } from "../../../lib/data/consultant-earnings-analytics";
import { readConsultantPayoutDetail } from "../../../lib/data/consultant-payout-detail";
import { deriveEarningsSchedule } from "../../../lib/dashboard/earnings-schedule";
import { derivePayoutPresentation } from "../../../lib/dashboard/earnings-state";
import { recordGatewayPayoutStatus } from "../../../lib/payments/payouts/gateway-payout-status";

/** Counts statements at the pg driver while `fn` runs. */
async function statementsOf(fn: () => Promise<unknown>): Promise<number> {
  const original = Client.prototype.query;
  let count = 0;
  Object.defineProperty(Client.prototype, "query", {
    configurable: true,
    writable: true,
    value: function query(this: Client, ...args: unknown[]) {
      count += 1;
      return Reflect.apply(original, this, args);
    },
  });
  try {
    await fn();
  } finally {
    Object.defineProperty(Client.prototype, "query", {
      configurable: true,
      writable: true,
      value: original,
    });
  }
  return count;
}

/** A ₹1,000 earning BATCHED in a PROCESSING payout, sent to RazorpayX when `submitted`, with RazorpayX's `status` stored. */
async function seedProcessingPayout(
  submitted: boolean,
  status: GatewayPayoutStatus | null,
) {
  const { host, earningId } = await seedEarning();
  const payout = await prisma.expertPayout.create({
    data: {
      expertProfileId: host.expertProfileId,
      provider: "RAZORPAY",
      providerPayoutId: submitted ? `pout_dbtier_${randomUUID()}` : null,
      amountPaise: BigInt(100_000),
      status: "PROCESSING",
      method: "BANK_TRANSFER",
      idempotencyKey: `payout_dbtier_${randomUUID()}`,
      approvedAt: new Date(),
    },
  });
  await prisma.expertEarnings.update({
    where: { id: earningId },
    data: { status: "BATCHED", payoutId: payout.id },
  });
  if (status) {
    await recordGatewayPayoutStatus(
      prisma,
      { rail: "expert", id: payout.id },
      status.toLowerCase(),
    );
  }
  return { host, expertProfileId: host.expertProfileId, payoutId: payout.id };
}

/** [label, line] from the schedule, the Payouts list and the payout page, and the page's last step. */
async function wordsEverywhere(expertProfileId: string, payoutId: string) {
  const now = new Date();
  const rows = await readEarningsSchedule(expertProfileId, now);
  const [line] = deriveEarningsSchedule(
    { rows, livePayoutsEnabled: true },
    {
      now,
      batchPayoutsCreatedAt: [],
      payoutBlocked: false,
      payoutsPaused: false,
      perPayoutCapPaise: null,
    },
  ).groups[0].lines;
  const { payouts } = await buildConsultantEarningsPayload(expertProfileId);
  const listed = derivePayoutPresentation(payouts[0]);
  const detail = await readConsultantPayoutDetail({
    payoutId,
    expertProfileId,
  });
  if (!detail) throw new Error("the owner's payout did not read");
  // As the payout page builds its input from the detail read.
  const page = derivePayoutPresentation({
    status: detail.status,
    amountPaise: detail.amountPaise,
    tdsAmountPaise: detail.tdsPaise,
    netAmountPaise: detail.netPaise,
    recoveredPaise: detail.recoveredPaise,
    tdsRateAppliedBps: detail.tdsRateBps,
    processedAt: detail.processedAt,
    gatewayUtr: detail.utr,
    submitted: detail.submitted,
    gatewayStatus: detail.gatewayStatus,
    failureReason: detail.failure,
    createdAt: detail.createdAt,
  });
  return {
    schedule: [line.label, line.line],
    list: [listed.label, listed.line],
    page: [page.label, page.line],
    lastStep: detail.timeline.at(-1)?.label,
  };
}

const SENDING = ["Being sent", "Being sent to your bank."];
const APPROVED = ["Approved", "Approved and waiting to be sent."];
const SENT = ["On its way", "Sent to your bank"];

it.each([
  ["claimed, no reply", false, null, SENDING, "Being sent"],
  ["PENDING", true, "PENDING", APPROVED, "Approved"],
  ["QUEUED", true, "QUEUED", APPROVED, "Approved"],
  ["SCHEDULED", true, "SCHEDULED", APPROVED, "Approved"],
  ["PROCESSING", true, "PROCESSING", SENT, "Sent to your bank"],
  ["PROCESSED, local row behind", true, "PROCESSED", SENT, "Sent to your bank"],
  ["sent before the status was kept", true, null, SENT, "Sent to your bank"],
  ["REVERSED, local row behind", true, "REVERSED", SENDING, "Being sent"],
  ["REJECTED, local row behind", true, "REJECTED", SENDING, "Being sent"],
  ["CANCELLED, local row behind", true, "CANCELLED", SENDING, "Being sent"],
  ["FAILED, local row behind", true, "FAILED", SENDING, "Being sent"],
] as const)(
  "%s: every reader says the same",
  async (_, submitted, status, words, lastStep) => {
    const { expertProfileId, payoutId } = await seedProcessingPayout(
      submitted,
      status,
    );
    expect(await wordsEverywhere(expertProfileId, payoutId)).toEqual({
      schedule: words,
      list: words,
      page: words,
      lastStep,
    });
  },
);

it("the payout page dates the sent step by RazorpayX's report, which a status read stores without touching updatedAt", async () => {
  const { expertProfileId, payoutId } = await seedProcessingPayout(true, null);
  const sentMonday = new Date(Date.now() - 2 * 24 * 60 * 60_000);
  await prisma.$executeRaw`UPDATE "ExpertPayout" SET "updatedAt" = ${sentMonday} WHERE "id" = ${payoutId}::uuid`;
  await recordGatewayPayoutStatus(
    prisma,
    { rail: "expert", id: payoutId },
    "processing",
  );
  const row = await prisma.expertPayout.findUniqueOrThrow({
    where: { id: payoutId },
    select: { gatewayStatusAt: true, updatedAt: true },
  });
  expect(row.updatedAt).toEqual(sentMonday);
  const detail = await readConsultantPayoutDetail({
    payoutId,
    expertProfileId,
  });
  expect(detail?.timeline.at(-1)).toEqual({
    label: "Sent to your bank",
    at: row.gatewayStatusAt,
  });
});

it("the earnings read gains no statement for RazorpayX's status, below and above the cap per payout", async () => {
  const { host, expertProfileId } = await seedProcessingPayout(true, "QUEUED");
  const read = () =>
    buildConsultantEarningsPayload(expertProfileId, {
      organizationId: null,
      known: { payoutsPausedAt: null },
    });
  await read(); // warm the connection
  const below = await statementsOf(read);

  await prisma.platformPayoutConfig.deleteMany();
  await prisma.platformPayoutConfig.create({
    data: {
      id: "singleton",
      payoutsStopped: false,
      autoApproveLimitPaise: 0,
      perPayoutCapPaise: 150_000,
      platformDailyCapPaise: null,
      expertDailyCapPaise: null,
    },
  });
  let above = 0;
  try {
    // The same expert with two ₹1,000 earnings available: above a ₹1,500 cap.
    await seedEarning(host);
    await seedEarning(host);
    expect((await read()).nextBatchTakesPaise).not.toBeNull();
    above = await statementsOf(read);
  } finally {
    await prisma.platformPayoutConfig.deleteMany();
  }
  // The payload alone; the route adds its profile read and the payout requirements.
  expect([below, above]).toEqual([21, 22]);
});
