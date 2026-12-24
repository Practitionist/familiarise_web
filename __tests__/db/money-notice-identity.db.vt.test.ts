/**
 * A money notice belongs to the event that caused it, not to its figures: a second top-up, failed
 * payment, reopened dispute or low-balance reminder that reads the same still rings.
 */
import { expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import prisma from "../../lib/prisma";
import {
  handleDisputeUpdated,
  handleOrgPaymentSuccess,
} from "../../app/api/webhooks/utils";
import { handlePaymentFailure } from "../../lib/payments/webhooks/handlers";
import { runWalletLowBalance } from "../../jobs/billing/wallet-low-balance";
import { NOVU_WORKFLOWS } from "../../lib/novu/workflows";
import {
  futureAt,
  HOUR_MS,
  seedConsultee,
  seedHost,
  seedOneToOne,
} from "./booking/harness";
import { seedHeldSeat, seedWebinar } from "./booking/harness-seats";
import { seedUser } from "./seed";

vi.mock("../../lib/cron/with-cron-lock", async () => ({
  ...(await vi.importActual<typeof import("../../lib/cron/with-cron-lock")>(
    "../../lib/cron/with-cron-lock",
  )),
  withCronLock: (
    await vi.importActual<typeof import("../fixtures/lock-mocks.vt")>(
      "../fixtures/lock-mocks.vt",
    )
  ).runWithLease,
}));

const bells = (
  userId: string,
  workflowId: (typeof NOVU_WORKFLOWS)[keyof typeof NOVU_WORKFLOWS],
) =>
  prisma.notificationOutbox.count({
    where: { workflowId, recipients: { has: userId } },
  });

/** A wallet organisation with one owner and a floor of ₹1,000. */
async function walletOrg() {
  const owner = await seedUser();
  const orgId = randomUUID();
  const account = await prisma.billingAccount.create({
    data: {
      ownerOrgId: orgId,
      billingEmail: "billing@acme.test",
      fundingSource: "WALLET",
      walletBalancePaise: BigInt(0),
      minBalancePaise: BigInt(100_000),
    },
  });
  await prisma.organization.create({
    data: {
      id: orgId,
      name: "Acme",
      slug: `db-tier-${orgId}`,
      status: "ACTIVE",
      billingAccountId: account.id,
    },
  });
  await prisma.orgMembership.create({
    data: {
      organizationId: orgId,
      userId: owner.userId,
      role: "OWNER",
      status: "ACTIVE",
    },
  });
  return { ownerId: owner.userId, orgId, accountId: account.id };
}

it("rings each of two equal wallet top-ups that leave the same balance, and a redelivered one once", async () => {
  const { ownerId, orgId, accountId } = await walletOrg();
  const topUp = async () => {
    const walletEntryOrderId = randomUUID();
    await prisma.walletTopUp.create({
      data: {
        billingAccountId: accountId,
        clientIdempotencyKey: walletEntryOrderId,
        gatewayOrderId: `order_${randomUUID()}`,
        amountPaise: BigInt(50_000),
        status: "PENDING",
      },
    });
    const paymentId = `pay_${randomUUID()}`;
    return () =>
      handleOrgPaymentSuccess(
        {
          type: "credit_purchase",
          walletEntryOrderId,
          organizationId: orgId,
          amountPaise: "50000",
        },
        paymentId,
        50_000,
      );
  };
  await (
    await topUp()
  )();
  // The first top-up is spent before the second lands.
  await prisma.billingAccount.update({
    where: { id: accountId },
    data: { walletBalancePaise: BigInt(0) },
  });
  const second = await topUp();
  await second();
  await second();
  expect(await bells(ownerId, NOVU_WORKFLOWS.ORG_WALLET_TOPUP_CONFIRMED)).toBe(
    2,
  );
});

it("reminds the owner of an unchanged low balance again after the cooldown", async () => {
  const { ownerId, accountId } = await walletOrg();
  await runWalletLowBalance({});
  await runWalletLowBalance({});
  expect(await bells(ownerId, NOVU_WORKFLOWS.ORG_WALLET_LOW)).toBe(1);
  await prisma.billingAccount.update({
    where: { id: accountId },
    data: { autoTopUpLastFiredAt: new Date(Date.now() - 25 * HOUR_MS) },
  });
  await runWalletLowBalance({});
  expect(await bells(ownerId, NOVU_WORKFLOWS.ORG_WALLET_LOW)).toBe(2);
});

it("rings each of two equal payments to one expert that failed for one reason", async () => {
  const host = await seedHost();
  const learner = await seedConsultee();
  for (const day of [5, 6]) {
    const startsAt = futureAt(day, 9);
    const { payment } = await seedOneToOne(
      "consultation",
      host,
      learner,
      { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
      {
        status: "PENDING",
        isTentative: true,
        payment: {
          status: "PENDING",
          amount: 100_000,
          expiresAt: new Date(Date.now() - HOUR_MS),
        },
      },
    );
    if (!payment) throw new Error("The booking has no payment");
    await handlePaymentFailure(payment.paymentIntent, "Card declined");
  }
  expect(await bells(learner.userId, NOVU_WORKFLOWS.PAYMENT_FAILED)).toBe(2);
});

it("rings each time a dispute under review is reopened", async () => {
  const { buyer, payment } = await seedHeldSeat(
    await seedWebinar({ capacity: 20, price: 50_000 }),
    { status: "SUCCEEDED", expiresAt: null },
  );
  const { disputeId } = await prisma.dispute.create({
    data: {
      paymentId: payment.id,
      amountPaise: BigInt(50_000),
      status: "NEEDS_RESPONSE",
      reason: "fraudulent",
      disputeId: `disp_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
    },
  });
  for (const status of [
    "under_review",
    "needs_response",
    "needs_response",
    "under_review",
    "needs_response",
  ])
    await handleDisputeUpdated(disputeId, status, null);
  expect(await bells(buyer.userId, NOVU_WORKFLOWS.DISPUTE_CREATED)).toBe(2);
});
