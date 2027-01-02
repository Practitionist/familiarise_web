/**
 * The one retry rule for a transient failure, on real Postgres: RazorpayX's transient failure is retried by
 * a successor payout an hour after attempt 1 failed and six hours after attempt 2 failed, at most three
 * attempts; the successor carries the earnings still owed, inherits the approval, counts once against the
 * day's caps, and never makes the weekly batch skip the expert's other earnings.
 */
// First: the payout doubles must be registered before any module below loads.
import { expect, it, vi } from "vitest";
import "./harness-payout-mock-setup";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { openPayoutControlsForSuite } from "./harness-payout-controls";

import { handleRazorpayPayoutWebhook } from "../../../app/api/webhooks/utils";
import { readEarningsSchedule } from "../../../lib/data/expert-earnings-schedule";
import { buildExpertEarningsPayload } from "../../../lib/data/expert-earnings-analytics";
import { deriveEarningsSchedule } from "../../../lib/dashboard/earnings-schedule";
import { derivePayoutPresentation } from "../../../lib/dashboard/earnings-state";
import {
  createPayoutBatchSlice,
  mintTransientRetries,
  processPayoutById,
} from "../../../lib/payments/payouts/payout-service";
import { runProcessPayouts } from "../../../lib/payments/payouts/scheduled-runs";
import { sentTodayPaise } from "../../../lib/payments/payouts/payout-controls";
import { MONEY_OWED_PAYMENT } from "../../../scripts/earnings/release-earnings";
import { reverse } from "./harness-earning-reversal";
import { seedUnpaidMemberOverage } from "./harness-overage";
import {
  bellMessageFor,
  deliverFailure,
  mintApproved,
  payoutOf,
  seedPayee,
  seedReadyEarning,
  send,
  sentPayout,
  seedVerifiedAccount,
} from "./harness-payout-failures";
import { payoutDoublesForSuite, razorpayX } from "./harness-payout-mocks";

const { createPayout } = razorpayX;

const SHARE = 400_000;

payoutDoublesForSuite();
openPayoutControlsForSuite();

/** The failure as RazorpayX reported it `minutesAgo` minutes before now. */
async function failedAgo(payoutId: string, minutesAgo: number) {
  await prisma.expertPayout.update({
    where: { id: payoutId },
    data: { failedAt: new Date(Date.now() - minutesAgo * 60_000) },
  });
}

async function transientlyFailed(code = "gateway_timeout") {
  const sent = await sentPayout(SHARE, createPayout);
  await deliverFailure(sent.providerPayoutId, { code, source: "gateway" });
  return { ...sent, first: sent.payout };
}

const successorOf = (payoutId: string) =>
  prisma.expertPayout.findUnique({ where: { retryOfPayoutId: payoutId } });

it("₹4,000 failed with gateway_timeout: process-payouts an hour later mints attempt 2 under its own key, sends it, and it completes; ₹4,000 is paid once", async () => {
  const { host, earning, first } = await transientlyFailed();
  expect(await payoutOf(first.id)).toMatchObject({
    status: "FAILED",
    failureClass: "TRANSIENT",
    attempt: 1,
  });
  expect(await bellMessageFor(first.id)).toEqual([
    "Your payout of ₹4,000 didn't go through because of a temporary problem with the bank transfer. We'll try again automatically in the next few hours. You don't need to do anything.",
  ]);
  await failedAgo(first.id, 61);

  await runProcessPayouts({ limit: 500 });

  const second = await successorOf(first.id);
  expect(second).toMatchObject({
    attempt: 2,
    amountPaise: SHARE,
    idempotencyKey: `retry_${first.id}`,
    createdBy: "SYSTEM_RETRY",
    payoutAccountId: first.payoutAccountId,
    batchId: first.batchId,
    approvedBy: first.approvedBy,
    holdGates: first.holdGates,
    status: "PROCESSING",
  });
  // The run also sends any other suite's approved payouts; this expert's money went out under two references.
  const references = createPayout.mock.calls.map(
    ([req]: { referenceId: string }[]) => req.referenceId,
  );
  expect(references.filter((r) => r === first.id)).toHaveLength(1);
  expect(references.filter((r) => r === second!.id)).toHaveLength(1);
  expect(
    await prisma.expertEarnings.findUniqueOrThrow({
      where: { id: earning.id },
    }),
  ).toMatchObject({ status: "BATCHED", payoutId: second!.id });

  await handleRazorpayPayoutWebhook("payout.processed", {
    id: second!.providerPayoutId!,
    status: "processed",
    utr: "UTR0000001",
  });
  expect(await payoutOf(second!.id)).toMatchObject({ status: "COMPLETED" });
  const paid = await prisma.expertPayout.findMany({
    where: { expertProfileId: host.expertProfileId, status: "COMPLETED" },
  });
  expect(paid.map((p) => p.amountPaise)).toEqual([SHARE]);
});

it("a payout RazorpayX holds for its scheduled time stays on its way, and no one is told its status is unknown", async () => {
  const { host, buyer } = await seedPayee();
  await seedReadyEarning(host.expertProfileId, buyer.userId, SHARE);
  const { id } = await mintApproved(host.expertProfileId);
  const providerPayoutId = await send(id, createPayout);

  await handleRazorpayPayoutWebhook("payout.updated", {
    id: providerPayoutId,
    status: "scheduled",
  });

  expect(await payoutOf(id)).toMatchObject({ status: "PROCESSING" });
  expect(
    await prisma.systemEvent.count({
      where: { message: { contains: providerPayoutId } },
    }),
  ).toBe(0);
});

it("two runs in the same hour mint one successor", async () => {
  const { first } = await transientlyFailed();
  await failedAgo(first.id, 61);

  const runs = await Promise.all([
    mintTransientRetries({ limit: 5 }),
    mintTransientRetries({ limit: 5 }),
  ]);

  expect(runs.reduce((n, r) => n + r.minted, 0)).toBe(1);
  expect(
    await prisma.expertPayout.count({ where: { retryOfPayoutId: first.id } }),
  ).toBe(1);
});

it("a run 30 minutes after the failure mints nothing", async () => {
  const { first } = await transientlyFailed();
  await failedAgo(first.id, 30);

  await mintTransientRetries({ limit: 5 });

  expect(await successorOf(first.id)).toBeNull();
});

it("while payouts are stopped, or the expert is paused, no retry is minted", async () => {
  const { host, first } = await transientlyFailed();
  await failedAgo(first.id, 61);
  await prisma.expertProfile.update({
    where: { id: host.expertProfileId },
    data: { payoutsPausedAt: new Date() },
  });
  await mintTransientRetries({ limit: 5 });
  expect(await successorOf(first.id)).toBeNull();

  await prisma.expertProfile.update({
    where: { id: host.expertProfileId },
    data: { payoutsPausedAt: null },
  });
  await prisma.platformPayoutConfig.update({
    where: { id: "singleton" },
    data: { payoutsStopped: true },
  });
  try {
    await mintTransientRetries({ limit: 5 });
    expect(await successorOf(first.id)).toBeNull();
  } finally {
    await prisma.platformPayoutConfig.update({
      where: { id: "singleton" },
      data: { payoutsStopped: false },
    });
  }
});

it("three transient failures end the retries: the earnings wait READY for the weekly batch, and the expert is told once", async () => {
  const { host, earning, first } = await transientlyFailed();
  await failedAgo(first.id, 61);
  await runProcessPayouts({ limit: 500 });
  const second = (await successorOf(first.id))!;
  await deliverFailure(second.providerPayoutId!, {
    code: "beneficiary_bank_offline",
    source: "beneficiary_bank",
  });

  // Five hours after attempt 2 failed is too soon.
  await failedAgo(second.id, 5 * 60);
  await mintTransientRetries({ limit: 5 });
  expect(await successorOf(second.id)).toBeNull();

  await failedAgo(second.id, 6 * 60 + 1);
  await runProcessPayouts({ limit: 500 });
  const third = (await successorOf(second.id))!;
  expect(third).toMatchObject({ attempt: 3, amountPaise: SHARE });
  await deliverFailure(third.providerPayoutId!, {
    code: "npci_beneficiary_timeout",
    source: "beneficiary_bank",
  });

  await failedAgo(third.id, 24 * 60);
  await mintTransientRetries({ limit: 5 });
  expect(await successorOf(third.id)).toBeNull();
  expect(
    await prisma.expertEarnings.findUniqueOrThrow({
      where: { id: earning.id },
    }),
  ).toMatchObject({ status: "READY", payoutId: null });
  expect(await bellMessageFor(third.id)).toEqual([
    "We tried three times to send your payout of ₹4,000 and the transfer didn't go through. The money is safe in your balance and will go out with the next weekly payout.",
  ]);
  expect(
    await prisma.systemEvent.count({
      where: {
        message: { startsWith: `PAYOUT_RETRIES_EXHAUSTED: payout ${third.id}` },
      },
    }),
  ).toBe(1);

  // The weekly batch takes them as a new first attempt.
  const weekly = await mintApproved(host.expertProfileId);
  expect(weekly).toMatchObject({
    attempt: 1,
    retryOfPayoutId: null,
    amountPaise: SHARE,
  });
});

it("a ₹1,000 refund between the failure and the retry: the successor is ₹3,000", async () => {
  const { earning, first } = await transientlyFailed();
  const refund = await prisma.refund.create({
    data: {
      paymentId: earning.paymentId,
      amountPaise: BigInt(125_000),
      status: "SUCCEEDED",
      refundId: `rfnd_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      cascadedAt: new Date(),
    },
  });
  await reverse(earning.id, 100_000, { cause: "REFUND", refundId: refund.id });
  await failedAgo(first.id, 61);

  await mintTransientRetries({ limit: 5 });

  expect(await successorOf(first.id)).toMatchObject({ amountPaise: 300_000 });
});

it("a successor minted during the Monday window does not make the batch skip the expert's other ₹2,000", async () => {
  const { host, buyer, first } = await transientlyFailed();
  await seedReadyEarning(host.expertProfileId, buyer.userId, 200_000);
  await failedAgo(first.id, 61);
  // The window opens after the failed payout's own batch.
  const windowStart = new Date();

  await mintTransientRetries({ limit: 5 });
  expect(await successorOf(first.id)).toMatchObject({ amountPaise: SHARE });
  const slice = await createPayoutBatchSlice({ limit: 1_000, windowStart });

  expect(slice.minted).toBeGreaterThanOrEqual(1);
  const batched = await prisma.expertPayout.findFirst({
    where: {
      expertProfileId: host.expertProfileId,
      batchId: slice.batchId,
    },
  });
  expect(batched).toMatchObject({ amountPaise: 200_000, attempt: 1 });
});

it("a payout returned before it completed and retried the same day counts once against the expert's daily cap", async () => {
  await prisma.platformPayoutConfig.update({
    where: { id: "singleton" },
    data: { expertDailyCapPaise: 500_000 },
  });
  try {
    const { host, buyer } = await seedPayee();
    await seedReadyEarning(host.expertProfileId, buyer.userId, SHARE);
    const first = await mintApproved(host.expertProfileId);
    const providerPayoutId = await send(first.id, createPayout);
    await deliverFailure(
      providerPayoutId,
      { code: "beneficiary_bank_failure", source: "beneficiary_bank" },
      "reversed",
    );
    expect(await payoutOf(first.id)).toMatchObject({
      status: "REVERSED",
      failureClass: "TRANSIENT",
    });
    // The returned payout still counts today, once.
    expect(await sentTodayPaise(prisma, new Date(), host.expertProfileId)).toBe(
      SHARE,
    );
    await failedAgo(first.id, 61);

    await runProcessPayouts({ limit: 500 });
    // Its retry is admitted today and replaces it in the day's total: still once.
    expect(await sentTodayPaise(prisma, new Date(), host.expertProfileId)).toBe(
      SHARE,
    );

    expect(await successorOf(first.id)).toMatchObject({
      status: "PROCESSING",
      amountPaise: SHARE,
    });
  } finally {
    await prisma.platformPayoutConfig.update({
      where: { id: "singleton" },
      data: { expertDailyCapPaise: null },
    });
  }
});

it("the database refuses a fourth attempt and a retry that names no payout", async () => {
  const { host } = await seedPayee();
  const base = {
    expertProfileId: host.expertProfileId,
    provider: "RAZORPAY" as const,
    amountPaise: BigInt(SHARE),
    method: "BANK_TRANSFER" as const,
  };
  const p1 = await prisma.expertPayout.create({
    data: { ...base, idempotencyKey: `payout_dbtier_${randomUUID()}` },
  });
  await expect(
    prisma.expertPayout.create({
      data: {
        ...base,
        idempotencyKey: `retry_${randomUUID()}`,
        attempt: 4,
        retryOfPayoutId: p1.id,
      },
    }),
  ).rejects.toThrow(/expert_payout_attempt_chain/);
  await expect(
    prisma.expertPayout.create({
      data: {
        ...base,
        idempotencyKey: `retry_${randomUUID()}`,
        attempt: 2,
      },
    }),
  ).rejects.toThrow(/expert_payout_attempt_chain/);
});

/** The schedule's line for the expert's earning, and the Payouts list's line for each payout, as the page derives them. */
async function linesRead(expertProfileId: string) {
  const now = new Date();
  const rows = await readEarningsSchedule(expertProfileId, now);
  const schedule = deriveEarningsSchedule(
    { rows, livePayoutsEnabled: true },
    {
      now,
      batchPayoutsCreatedAt: [],
      payoutBlocked: false,
      payoutsPaused: false,
      perPayoutCapPaise: null,
    },
  ).groups.flatMap((g) => g.lines.map((l) => l.line));
  const { payouts } = await buildExpertEarningsPayload(expertProfileId);
  const list = Object.fromEntries(
    payouts.map((p) => [p.id, derivePayoutPresentation(p).line]),
  );
  return { schedule, list };
}

it("the schedule and the Payouts list say what is true before the retry, while it is sent, and after", async () => {
  const { host, first } = await transientlyFailed();
  const retrying =
    "Your payout of ₹4,000 didn't go through because of a temporary problem with the bank transfer. We'll try again automatically in the next few hours. You don't need to do anything.";

  // Waiting for the retry: both readers promise it.
  let read = await linesRead(host.expertProfileId);
  expect(read.schedule).toEqual([retrying]);
  expect(read.list[first.id]).toBe(retrying);

  // Minted, not yet sent: approved, and the failed row keeps only what stays true.
  await failedAgo(first.id, 61);
  await mintTransientRetries({ limit: 5 });
  const second = (await successorOf(first.id))!;
  read = await linesRead(host.expertProfileId);
  expect(read.schedule).toEqual(["Approved and waiting to be sent."]);
  expect(read.list[second.id]).toBe("Approved and waiting to be sent.");
  expect(read.list[first.id]).toBe(
    "Your payout of ₹4,000 didn't go through because of a temporary problem with the bank transfer.",
  );

  // Sent, with no status kept from RazorpayX's reply: never "Sent to your bank" for a retry.
  createPayout.mockResolvedValueOnce({ id: `pout_${randomUUID()}` });
  await processPayoutById(second.id);
  expect(await payoutOf(second.id)).toMatchObject({
    status: "PROCESSING",
    gatewayStatus: null,
  });
  read = await linesRead(host.expertProfileId);
  expect(read.schedule).toEqual(["Being sent to your bank."]);
  expect(read.list[second.id]).toBe("Being sent to your bank.");

  // RazorpayX reports processing: now it is sent.
  await handleRazorpayPayoutWebhook("payout.processing", {
    id: (await payoutOf(second.id)).providerPayoutId!,
    status: "processing",
  });
  read = await linesRead(host.expertProfileId);
  expect(read.schedule).toEqual(["Sent to your bank"]);
});

it("a bad-account failure reads its whole notice while the money waits, and its first sentence once a later payout takes it", async () => {
  const { host, buyer, account } = await seedPayee();
  await seedReadyEarning(host.expertProfileId, buyer.userId, SHARE);
  const first = await mintApproved(host.expertProfileId);
  await deliverFailure(await send(first.id, createPayout), {
    code: "bank_account_closed",
  });
  expect((await linesRead(host.expertProfileId)).list[first.id]).toMatch(
    /^Your bank couldn't accept your payout of ₹4,000 because the account details aren't valid \(the bank said: account closed\)\. The money is safe in your balance\./,
  );

  await prisma.payoutAccount.update({
    where: { id: account.id },
    data: { isVerified: true, nameCheck: "MATCHED" },
  });
  await mintApproved(host.expertProfileId);
  expect((await linesRead(host.expertProfileId)).list[first.id]).toBe(
    "Your bank couldn't accept your payout of ₹4,000 because the account details aren't valid (the bank said: account closed).",
  );
});

it("one retry whose transaction fails is reported and skipped; the run still sends the other approved payouts", async () => {
  const { first } = await transientlyFailed();
  await failedAgo(first.id, 61);
  const payee = await seedPayee();
  await seedReadyEarning(payee.host.expertProfileId, payee.buyer.userId, SHARE);
  const other = await mintApproved(payee.host.expertProfileId);
  const transaction = vi
    .spyOn(prisma, "$transaction")
    .mockImplementationOnce(async () => {
      throw new Error("the candidate's transaction timed out");
    });
  try {
    const run = await runProcessPayouts({ limit: 500 });
    expect(run.retryFailures).toBe(1);
  } finally {
    transaction.mockRestore();
  }
  expect(await payoutOf(other.id)).toMatchObject({ status: "PROCESSING" });
});

it("fifty older failures that cannot be retried do not hide a newer one that can", async () => {
  const stale = await seedPayee();
  const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60_000);
  await prisma.expertPayout.createMany({
    data: Array.from({ length: 50 }, () => ({
      expertProfileId: stale.host.expertProfileId,
      provider: "RAZORPAY" as const,
      providerPayoutId: `pout_${randomUUID()}`,
      amountPaise: BigInt(SHARE),
      status: "FAILED" as const,
      method: "BANK_TRANSFER" as const,
      idempotencyKey: `payout_dbtier_${randomUUID()}`,
      payoutAccountId: stale.account.id,
      failureClass: "TRANSIENT" as const,
      failureCode: "gateway_timeout",
      failedAt: twoDaysAgo,
    })),
  });
  const { first } = await transientlyFailed();
  await failedAgo(first.id, 61);

  await mintTransientRetries({ limit: 5 });

  expect(await successorOf(first.id)).toMatchObject({ attempt: 2 });
});

type Payee = Awaited<ReturnType<typeof seedPayee>>;

/** A payout RazorpayX failed transiently `minutesAgo` minutes ago and the one earning it released. */
async function failedWithReleased(
  { host, buyer, account }: Payee,
  sharePaise: number,
  minutesAgo: number,
) {
  const payout = await prisma.expertPayout.create({
    data: {
      expertProfileId: host.expertProfileId,
      provider: "RAZORPAY",
      providerPayoutId: `pout_${randomUUID()}`,
      amountPaise: BigInt(sharePaise),
      status: "FAILED",
      method: "BANK_TRANSFER",
      idempotencyKey: `payout_dbtier_${randomUUID()}`,
      payoutAccountId: account.id,
      failureClass: "TRANSIENT",
      failureCode: "gateway_timeout",
      failedAt: new Date(Date.now() - minutesAgo * 60_000),
    },
  });
  const earning = await seedReadyEarning(
    host.expertProfileId,
    buyer.userId,
    sharePaise,
  );
  await prisma.expertEarnings.update({
    where: { id: earning.id },
    data: { releasedFromPayoutId: payout.id },
  });
  return {
    payoutId: payout.id,
    earningId: earning.id,
    paymentId: earning.paymentId,
    userId: buyer.userId,
  };
}

type Released = Awaited<ReturnType<typeof failedWithReleased>>;

/** A refund that has not reached the earning yet: in flight, or already cascaded. */
const refundOf = (paymentId: string, cascaded: boolean) =>
  prisma.refund.create({
    data: {
      paymentId,
      amountPaise: BigInt(1_000),
      status: cascaded ? "SUCCEEDED" : "PENDING",
      refundId: `rfnd_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      cascadedAt: cascaded ? new Date() : null,
    },
  });

/** Each clause that blocks an earning's payment, made true; a clause added to the rule needs its row here. */
const BLOCKS: Record<
  keyof typeof MONEY_OWED_PAYMENT,
  (r: Released) => Promise<unknown>
> = {
  refundInFlight: ({ paymentId }) => refundOf(paymentId, false),
  activeDispute: ({ paymentId }) =>
    prisma.dispute.create({
      data: {
        paymentId,
        amountPaise: BigInt(1_000),
        reason: "database tier",
        status: "NEEDS_RESPONSE",
        disputeId: `disp_dbtier_${randomUUID()}`,
        paymentGateway: "RAZORPAY",
      },
    }),
  refundOwed: ({ paymentId }) =>
    prisma.payment.update({
      where: { id: paymentId },
      data: {
        refundOwedKey: `dbtier-owed:${paymentId}`,
        refundOwedPaise: BigInt(1_000),
        refundOwedReason: "database tier",
        refundOwedAt: new Date(),
      },
    }),
  memberOverageUnpaid: ({ paymentId, userId }) =>
    seedUnpaidMemberOverage({ id: paymentId, amountPaise: 500_000 }, userId),
};

it("fifty older failures whose earnings are held or below ₹250 do not hide a newer one that can be retried", async () => {
  const blocked = await seedPayee();
  const blocks = [
    async () => undefined,
    BLOCKS.refundInFlight,
    BLOCKS.activeDispute,
    BLOCKS.refundOwed,
  ];
  for (let i = 0; i < 52; i += 1) {
    const block = blocks[i % blocks.length];
    // The first kind is only too small: ₹249.99.
    const share = i % blocks.length === 0 ? 24_999 : SHARE;
    await block(await failedWithReleased(blocked, share, 2 * 24 * 60));
  }
  const good = await failedWithReleased(await seedPayee(), SHARE, 61);

  const run = await mintTransientRetries({ limit: 5 });

  expect(await successorOf(good.payoutId)).toMatchObject({
    attempt: 2,
    amountPaise: SHARE,
  });
  expect(run).toMatchObject({ minted: 1, failed: 0, skipped: 0 });
});

it.each(Object.entries(BLOCKS))(
  "a failure whose earning is held by %s is never picked",
  async (_clause, block) => {
    const held = await failedWithReleased(await seedPayee(), SHARE, 61);
    await block(held);

    const run = await mintTransientRetries({ limit: 5 });

    // Picked and then refused by the transaction would count as skipped.
    expect(run).toMatchObject({ minted: 0, failed: 0, skipped: 0 });
    expect(await successorOf(held.payoutId)).toBeNull();
  },
);

it("the ₹250 minimum is read net of refunds: ₹250 left is retried, ₹249.99 left is not picked", async () => {
  const at = await failedWithReleased(await seedPayee(), 26_000, 61);
  const below = await failedWithReleased(await seedPayee(), 26_000, 61);
  for (const [r, paise] of [
    [at, 1_000],
    [below, 1_001],
  ] as const) {
    const refund = await refundOf(r.paymentId, true);
    await reverse(r.earningId, paise, { cause: "REFUND", refundId: refund.id });
  }

  const run = await mintTransientRetries({ limit: 5 });

  expect(run).toMatchObject({ minted: 1, failed: 0, skipped: 0 });
  expect(await successorOf(at.payoutId)).toMatchObject({ amountPaise: 25_000 });
  expect(await successorOf(below.payoutId)).toBeNull();
});

it("a hold placed between the pick and the mint still stops the retry", async () => {
  const picked = await failedWithReleased(await seedPayee(), SHARE, 61);
  const transaction = prisma.$transaction.bind(prisma);
  const spy = vi.spyOn(prisma, "$transaction").mockImplementationOnce((async (
    ...args: Parameters<typeof transaction>
  ) => {
    await BLOCKS.refundOwed(picked);
    return transaction(...args);
  }) as typeof prisma.$transaction);
  try {
    expect(await mintTransientRetries({ limit: 5 })).toMatchObject({
      minted: 0,
      skipped: 1,
    });
  } finally {
    spy.mockRestore();
  }
  expect(await successorOf(picked.payoutId)).toBeNull();
});

it("a transient failure promises no retry once the expert's default account is another, nor the weekly payout while the expert is paused", async () => {
  const moved = await sentPayout(SHARE, createPayout);
  await seedVerifiedAccount(moved.host.expertProfileId);
  await deliverFailure(moved.providerPayoutId, { code: "gateway_timeout" });
  expect(await bellMessageFor(moved.payout.id)).toEqual([
    "Your payout of ₹4,000 didn't go through because of a temporary problem with the bank transfer. The money is safe in your balance. We'll send it to your current account with the next weekly payout that account can take.",
  ]);

  const { host, first } = await transientlyFailed();
  await failedAgo(first.id, 61);
  await runProcessPayouts({ limit: 500 });
  const second = (await successorOf(first.id))!;
  await deliverFailure(second.providerPayoutId!, { code: "gateway_timeout" });
  await failedAgo(second.id, 6 * 60 + 1);
  await runProcessPayouts({ limit: 500 });
  const third = (await successorOf(second.id))!;
  await prisma.expertProfile.update({
    where: { id: host.expertProfileId },
    data: { payoutsPausedAt: new Date() },
  });
  await deliverFailure(third.providerPayoutId!, { code: "gateway_timeout" });
  expect(await bellMessageFor(third.id)).toEqual([
    "We tried three times to send your payout of ₹4,000 and the transfer didn't go through.",
  ]);
});
