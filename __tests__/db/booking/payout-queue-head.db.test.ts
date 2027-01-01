/**
 * A run sends at most so many payouts, and checks the balance for those alone. One whose payment has money owed on it
 * can't be sent, so it takes no place in that check and never keeps a larger payout behind it waiting.
 */
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import "./harness-payout-mock-setup";
import prisma from "../../../lib/prisma";
import { assertPayoutBalance } from "../../../lib/payments/payouts/balance-preflight";
import { processPendingOrgPayouts } from "../../../lib/payments/payouts/org-payout-service";
import { processApprovedPayouts } from "../../../lib/payments/payouts/payout-service";
import { seedOrg } from "../enterprise/harness-receipt-disputes";
import { openPayoutControlsForSuite } from "./harness-payout-controls";
import {
  approvedOrgPayout,
  mintApproved,
  seedPayee,
  seedReadyEarning,
  seedReadyOrgShare,
} from "./harness-payout-failures";
import { payoutDoublesForSuite, razorpayX } from "./harness-payout-mocks";

const SMALL = 30_000;
const LARGE = 5_000_000;

payoutDoublesForSuite();
openPayoutControlsForSuite();
beforeAll(() => {
  process.env.ENABLE_LIVE_PAYOUTS = "true";
});
afterAll(() => {
  delete process.env.ENABLE_LIVE_PAYOUTS;
});
beforeEach(() => {
  vi.mocked(assertPayoutBalance).mockImplementation(async () => ({
    ok: true,
    balancePaise: null,
  }));
});

const oweRefund = (paymentId: string) =>
  prisma.payment.update({
    where: { id: paymentId },
    data: {
      refundOwedKey: `cancel:${paymentId}`,
      refundOwedPaise: BigInt(1_000),
      refundOwedReason: "db tier",
      refundOwedAt: new Date(),
    },
    select: { id: true },
  });

it("an expert's ₹50,000 goes although two ₹300 payouts ahead of it are held", async () => {
  await prisma.expertPayout.updateMany({
    where: { status: "APPROVED" },
    data: { status: "CANCELLED" },
  });
  const seed = async (share: number) => {
    const { host, buyer } = await seedPayee();
    const earning = await seedReadyEarning(
      host.expertProfileId,
      buyer.userId,
      share,
    );
    return { earning, payout: await mintApproved(host.expertProfileId) };
  };
  const held = [await seed(SMALL), await seed(SMALL)];
  for (const { earning } of held) await oweRefund(earning.paymentId);
  const { payout } = await seed(LARGE);

  await processApprovedPayouts({ limit: 2 });

  expect(vi.mocked(assertPayoutBalance)).toHaveBeenCalledWith(LARGE);
  expect(razorpayX.createPayout).toHaveBeenCalledTimes(1);
  expect(
    await prisma.expertPayout.findUniqueOrThrow({
      where: { id: payout.id },
      select: { status: true },
    }),
  ).toEqual({ status: "PROCESSING" });
  for (const { payout: waits } of held) {
    expect(
      await prisma.expertPayout.findUniqueOrThrow({
        where: { id: waits.id },
        select: { status: true },
      }),
    ).toEqual({ status: "APPROVED" });
  }
});

it("an organisation's ₹50,000 goes although two ₹300 payouts ahead of it are held", async () => {
  await prisma.organizationPayout.updateMany({
    where: { status: "APPROVED" },
    data: { status: "CANCELLED" },
  });
  const seed = async (share: number) => {
    const { orgId } = await seedOrg("WALLET");
    const { host } = await seedPayee();
    const earning = await seedReadyOrgShare(orgId, host.expertProfileId, share);
    return { earning, payoutId: await approvedOrgPayout(orgId) };
  };
  const held = [await seed(SMALL), await seed(SMALL)];
  for (const { earning } of held) await oweRefund(earning.paymentId);
  const { payoutId } = await seed(LARGE);

  await processPendingOrgPayouts({ limit: 2 });

  expect(
    await prisma.organizationPayout.findUniqueOrThrow({
      where: { id: payoutId },
      select: { status: true },
    }),
  ).toEqual({ status: "PROCESSING" });
  expect(razorpayX.createPayout).toHaveBeenCalledTimes(1);
});
