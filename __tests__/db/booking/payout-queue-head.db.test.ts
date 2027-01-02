/**
 * A run sends at most so many payouts, and checks the balance for those alone. One whose payment has money owed on it
 * can't be sent, so it takes no place in that check and never keeps a larger payout behind it waiting.
 */
import { afterAll, beforeAll, expect, it, vi } from "vitest";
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
/** Two held payouts at the head, one behind them that can go, and what RazorpayX holds. */
const QUEUES = [
  ["₹50,000 goes although two ₹300 ahead of it are held", SMALL, LARGE, LARGE],
  [
    "₹300 goes although RazorpayX holds too little for the two ₹50,000 held ahead of it",
    LARGE,
    SMALL,
    1_000_000,
  ],
] as const;
const holds = (balancePaise: number) =>
  vi.mocked(assertPayoutBalance).mockImplementation(async (paise) => ({
    ok: paise <= balancePaise,
    balancePaise,
  }));

payoutDoublesForSuite();
openPayoutControlsForSuite();
beforeAll(() => {
  process.env.ENABLE_LIVE_PAYOUTS = "true";
});
afterAll(() => {
  delete process.env.ENABLE_LIVE_PAYOUTS;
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

it.each(QUEUES)("an expert's %s", async (_name, ahead, behind, balance) => {
  holds(balance);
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
  const held = [await seed(ahead), await seed(ahead)];
  for (const { earning } of held) await oweRefund(earning.paymentId);
  const { payout } = await seed(behind);

  await processApprovedPayouts({ limit: 2 });

  expect(vi.mocked(assertPayoutBalance)).toHaveBeenCalledWith(behind);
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

it.each(QUEUES)(
  "an organisation's %s",
  async (_name, ahead, behind, balance) => {
    holds(balance);
    await prisma.organizationPayout.updateMany({
      where: { status: "APPROVED" },
      data: { status: "CANCELLED" },
    });
    const seed = async (share: number) => {
      const { orgId } = await seedOrg("WALLET");
      const { host } = await seedPayee();
      const earning = await seedReadyOrgShare(
        orgId,
        host.expertProfileId,
        share,
      );
      return { earning, payoutId: await approvedOrgPayout(orgId) };
    };
    const held = [await seed(ahead), await seed(ahead)];
    for (const { earning } of held) await oweRefund(earning.paymentId);
    const { payoutId } = await seed(behind);

    await processPendingOrgPayouts({ limit: 2 });

    expect(
      await prisma.organizationPayout.findUniqueOrThrow({
        where: { id: payoutId },
        select: { status: true },
      }),
    ).toEqual({ status: "PROCESSING" });
    expect(razorpayX.createPayout).toHaveBeenCalledTimes(1);
  },
);
