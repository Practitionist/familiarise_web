/**
 * A class session ruled not held while its share sits in a payout already claimed for sending, on real Postgres:
 * until the gateway request starts the payout is cancelled and nothing goes to the bank; once it starts the share
 * stays, and one the bank hands back is not paid again. Two rulings on one payout take turns.
 */
// First: the payout doubles must be registered before any module below loads.
import { beforeEach, describe, expect, it, vi } from "vitest";
import "./harness-payout-mock-setup";
import prisma from "../../../lib/prisma";
import { seedHost, seedLearner } from "./harness";
import {
  accrue,
  classWithSeat,
  DAY_MS,
  expertRows,
  orgRow,
  rulesHeld,
  ruled,
  soloClassWithSeat,
} from "./harness-class-pay";
import { openPayoutControlsForSuite } from "./harness-payout-controls";
import {
  deliverFailure,
  mintApproved,
  payoutOf,
  seedReadyEarning,
  seedVerifiedAccount,
  send,
} from "./harness-payout-failures";
import { payoutDoublesForSuite, razorpayX } from "./harness-payout-mocks";
import { balancePaise } from "./harness-payouts";

// The payout doubles keep the real flags beside live payouts; the organisation split reads this one.
vi.hoisted(() => {
  process.env.ENABLE_HOST_ORGS = "true";
});

/** Runs once, after a send's staging committed and before its start mark. */
const hooks = vi.hoisted(() => ({
  beforeMark: null as null | (() => Promise<unknown>),
  beforeCancel: null as null | (() => Promise<unknown>),
}));
vi.mock("../../../lib/payments/payouts/payout-controls", async () => {
  const actual = await vi.importActual<
    typeof import("../../../lib/payments/payouts/payout-controls")
  >("../../../lib/payments/payouts/payout-controls");
  const hooked =
    <A extends unknown[], R>(mark: (...a: A) => Promise<R>) =>
    async (...a: A) => {
      const run = hooks.beforeMark;
      hooks.beforeMark = null;
      await run?.();
      return mark(...a);
    };
  return {
    ...actual,
    markExpertSendStarting: hooked(actual.markExpertSendStarting),
    markOrgSendStarting: hooked(actual.markOrgSendStarting),
  };
});
vi.mock("../../../lib/payments/payouts/cancel-open-payouts", async () => {
  const actual = await vi.importActual<
    typeof import("../../../lib/payments/payouts/cancel-open-payouts")
  >("../../../lib/payments/payouts/cancel-open-payouts");
  return {
    ...actual,
    cancelOpenPayoutsForPayments: async (
      ...a: Parameters<typeof actual.cancelOpenPayoutsForPayments>
    ) => {
      await hooks.beforeCancel?.();
      return actual.cancelOpenPayoutsForPayments(...a);
    },
  };
});

import {
  createPayoutBatch,
  processPayoutById,
} from "../../../lib/payments/payouts/payout-service";
import {
  createOrgPayoutBatch,
  processOrgPayout,
} from "../../../lib/payments/payouts/org-payout-service";
import { releaseEarningsFromHold } from "../../../scripts/earnings/release-earnings";

openPayoutControlsForSuite();
payoutDoublesForSuite();
beforeEach(() => {
  hooks.beforeMark = null;
  hooks.beforeCancel = null;
  razorpayX.createPayout.mockReset();
});

/** One session's share of a Rs 6,000 seat. */
const SHARE = 120_000;
const OTHER = 80_000;

/** Session 1 was held and its share is in an approved payout, beside another sale's share. */
async function shareApproved() {
  const host = await seedHost();
  const { expertProfileId } = host;
  await seedVerifiedAccount(expertProfileId);
  const w = await soloClassWithSeat(host);
  await rulesHeld(w.cls, 1);
  await releaseEarningsFromHold();
  const other = await seedReadyEarning(
    expertProfileId,
    (await seedLearner()).userId,
    OTHER,
  );
  const payout = await mintApproved(expertProfileId);
  expect(payout.amountPaise).toBe(SHARE + OTHER);
  return { ...w, expertProfileId, otherId: other.id, payout };
}

const shareOf = async (paymentId: string, ordinal = 0) => {
  const row = (await expertRows(paymentId))[ordinal];
  return {
    status: row.status,
    payoutId: row.payoutId,
    dated: row.holdUntilAt !== null,
  };
};
const TAKEN_BACK = { status: "PENDING", payoutId: null, dated: false };

describe("a payout claimed and not sent", () => {
  it("is cancelled by the ruling: nothing goes to the bank and the next payout leaves the share out", async () => {
    const w = await shareApproved();
    hooks.beforeMark = () => ruled(w.cls, 1, "CUT_SHORT");

    expect(await processPayoutById(w.payout.id)).toMatchObject({
      success: false,
      skipped: true,
    });
    expect(razorpayX.createPayout).not.toHaveBeenCalled();
    const cancelled = await payoutOf(w.payout.id);
    expect({
      status: cancelled.status,
      admitted: cancelled.dailyCapAdmittedAt,
      deducted: cancelled.tdsDeductedAt,
      net: cancelled.netAmountPaise,
      tds: Number(cancelled.tdsAmountPaise),
      started: cancelled.sendStartedAt,
    }).toEqual({
      status: "CANCELLED",
      admitted: null,
      deducted: null,
      net: null,
      tds: 0,
      started: null,
    });
    expect(await shareOf(w.seat.paymentId)).toEqual(TAKEN_BACK);

    await createPayoutBatch([w.expertProfileId]);
    const next = await prisma.expertPayout.findFirstOrThrow({
      where: { expertProfileId: w.expertProfileId, id: { not: w.payout.id } },
    });
    expect(next.amountPaise).toBe(OTHER);
  });

  it("stays when its request started first, and the share the bank hands back is not paid again", async () => {
    const w = await shareApproved();
    razorpayX.createPayout.mockImplementation(async () => {
      await ruled(w.cls, 1, "CUT_SHORT");
      return { id: `pout_${w.payout.id}`, status: "processing" };
    });

    expect(await processPayoutById(w.payout.id)).toMatchObject({
      success: true,
    });
    expect(await shareOf(w.seat.paymentId)).toMatchObject({
      status: "BATCHED",
      payoutId: w.payout.id,
    });

    await deliverFailure(`pout_${w.payout.id}`, { code: "bank_down" });
    expect(await shareOf(w.seat.paymentId)).toEqual(TAKEN_BACK);
    expect(
      (
        await prisma.expertEarnings.findUniqueOrThrow({
          where: { id: w.otherId },
        })
      ).status,
    ).toBe("READY");
  });
});

it("an organisation's payout claimed and not sent is cancelled by the ruling too", async () => {
  vi.stubEnv("ENABLE_LIVE_PAYOUTS", "true");
  const w = await classWithSeat({ price: 600_000 });
  await accrue(w.seat.paymentId);
  for (const n of [1, 2, 3, 4]) await rulesHeld(w.cls, n);
  await releaseEarningsFromHold();
  const settledAt = new Date(Date.now() - 3 * DAY_MS);
  const account = await prisma.organizationPayoutAccount.create({
    data: {
      organizationId: w.orgId,
      accountHolderName: "Host org",
      accountNumberLast4: "4321",
      bankName: "Test Bank",
      ifscCode: "TEST0000001",
      razorpayFundAccountId: `fa_dbtier_${w.orgId}`,
      status: "VERIFIED",
      verifiedAt: settledAt,
    },
  });
  await prisma.$executeRaw`UPDATE "OrganizationPayoutAccount" SET "updatedAt" = ${settledAt} WHERE id = ${account.id}`;
  const minted = await createOrgPayoutBatch(
    w.orgId,
    new Date(Date.now() - 90 * DAY_MS),
    new Date(Date.now() + DAY_MS),
  );
  await prisma.organizationPayout.updateMany({
    where: { organizationId: w.orgId },
    data: { status: "APPROVED", platformHeldAt: null },
  });
  hooks.beforeMark = () => ruled(w.cls, 4, "CUT_SHORT");

  await processOrgPayout(minted.payoutId);

  expect(razorpayX.createPayout).not.toHaveBeenCalled();
  const payout = await prisma.organizationPayout.findUniqueOrThrow({
    where: { id: minted.payoutId },
  });
  expect({
    status: payout.status,
    deducted: payout.tdsDeductedAt,
    fund: payout.sentFundAccountId,
  }).toEqual({ status: "CANCELLED", deducted: null, fund: null });
  const share = await orgRow(w.seat.paymentId);
  expect([share.status, share.orgPayoutId, share.holdUntilAt]).toEqual([
    "PENDING",
    null,
    null,
  ]);
  vi.unstubAllEnvs();
});

it("two rulings on shares of one payout both finish", async () => {
  const host = await seedHost();
  await seedVerifiedAccount(host.expertProfileId);
  const first = await soloClassWithSeat(host);
  // The expert's two classes run at different hours.
  await prisma.$executeRaw`UPDATE "AppointmentOccurrence" SET "startsAt" = "startsAt" - interval '3 hours', "endsAt" = "endsAt" - interval '3 hours' WHERE "appointmentId" = ${first.cls.appointmentId}`;
  const second = await soloClassWithSeat(host, 400_000);
  await rulesHeld(first.cls, 1);
  await rulesHeld(second.cls, 2);
  await releaseEarningsFromHold();
  const payout = await mintApproved(host.expertProfileId);
  expect(payout.amountPaise).toBe(200_000);

  // Each ruling has locked what it locks first before either cancels the payout.
  let arrived = 0;
  hooks.beforeCancel = async () => {
    arrived += 1;
    const until = Date.now() + 1_500;
    while (arrived < 2 && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  await Promise.all([
    ruled(first.cls, 1, "CUT_SHORT"),
    ruled(second.cls, 2, "CUT_SHORT"),
  ]);

  expect((await payoutOf(payout.id)).status).toBe("CANCELLED");
  for (const w of [first, second]) {
    expect(await shareOf(w.seat.paymentId)).toEqual(TAKEN_BACK);
  }
});

it("a share paid out of order counts: with one session left standing, the unsent one is taken back", async () => {
  const host = await seedHost();
  await seedVerifiedAccount(host.expertProfileId);
  const w = await soloClassWithSeat(host);
  await rulesHeld(w.cls, 1);
  await rulesHeld(w.cls, 2);
  await releaseEarningsFromHold();
  const [lower] = await expertRows(w.seat.paymentId);
  await prisma.expertEarnings.update({
    where: { id: lower.id },
    data: { status: "HELD", preHoldStatus: "READY" },
  });
  const payout = await mintApproved(host.expertProfileId);
  await send(payout.id, razorpayX.createPayout);
  expect(await shareOf(w.seat.paymentId, 1)).toMatchObject({
    status: "BATCHED",
  });

  await ruled(w.cls, 2, "CUT_SHORT");
  const [held, sent] = await expertRows(w.seat.paymentId);
  expect({ pre: held.preHoldStatus, date: held.holdUntilAt }).toEqual({
    pre: "PENDING",
    date: null,
  });
  expect(sent.status).toBe("BATCHED");
  expect(await balancePaise("EXPERT_RECEIVABLE", host.expertProfileId)).toBe(0);
});
