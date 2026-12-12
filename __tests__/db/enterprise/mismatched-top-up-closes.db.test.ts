/**
 * A top-up whose capture does not match it is never credited, and once Razorpay reports that
 * capture refunded in full the sweep closes it, on real Postgres: it leaves Stuck work and is
 * not read again, and the wallet and ledger never see it.
 */
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";

jest.mock("../../../lib/cron/with-cron-lock", () => ({
  ...jest.requireActual("../../../lib/cron/with-cron-lock"),
  withCronLock: jest.requireActual("../../fixtures/lock-mocks").runWithLease,
}));
const readCapture = jest.fn();
jest.mock("../../../lib/payments/core/razorpay", () => ({
  ...jest.requireActual("../../../lib/payments/core/razorpay"),
  readRazorpayPaymentCapture: (...a: unknown[]) => readCapture(...a),
}));

import { uncreditedTopUpWhere } from "../../../lib/backoffice/queue-predicates";
import { sweepOrphanedTopupCaptures } from "../../../scripts/cleanup/sweep-orphaned-topup-captures";

/** ₹1,000.00 authorised; the gateway took ₹100.00. */
const AUTHORISED = 100_000;
const CAPTURED = 10_000;

async function mismatchedTopUp() {
  const org = await prisma.organization.create({
    data: { name: "Acme", slug: `db-tier-${randomUUID()}`, status: "ACTIVE" },
  });
  const account = await prisma.billingAccount.create({
    data: {
      ownerOrgId: org.id,
      billingEmail: "billing@acme.test",
      fundingSource: "WALLET",
      walletBalancePaise: BigInt(0),
    },
  });
  const topUp = await prisma.walletTopUp.create({
    data: {
      billingAccountId: account.id,
      clientIdempotencyKey: `we_${randomUUID()}`,
      gatewayOrderId: `order_${randomUUID()}`,
      gatewayPaymentId: `pay_${randomUUID()}`,
      amountPaise: BigInt(AUTHORISED),
      status: "PENDING",
      capturedAt: new Date(Date.now() - 600_000),
    },
  });
  const gatewaySays = (status: "captured" | "refunded") =>
    readCapture.mockImplementation(async () => ({
      status,
      amountPaise: CAPTURED,
      orderId: topUp.gatewayOrderId,
    }));
  const state = async () => {
    const row = await prisma.walletTopUp.findUniqueOrThrow({
      where: { id: topUp.id },
    });
    return {
      status: row.status,
      closed: row.captureRefundedAt !== null,
      listed: await prisma.walletTopUp.count({
        where: { id: topUp.id, ...uncreditedTopUpWhere(new Date()) },
      }),
      balance: (
        await prisma.billingAccount.findUniqueOrThrow({
          where: { id: account.id },
        })
      ).walletBalancePaise,
      journals: await prisma.ledgerTransaction.count({
        where: { idempotencyKey: `topup:${topUp.clientIdempotencyKey}` },
      }),
    };
  };
  return { gatewaySays, state };
}

beforeEach(() => readCapture.mockReset());

it("stays open while captured, closes once refunded in full, and is not read again", async () => {
  const { gatewaySays, state } = await mismatchedTopUp();

  gatewaySays("captured");
  const first = await sweepOrphanedTopupCaptures();
  expect(first).toMatchObject({ mismatched: 1, closed: 0, recredited: 0 });
  expect(await state()).toEqual({
    status: "PENDING",
    closed: false,
    listed: 1,
    balance: 0,
    journals: 0,
  });

  gatewaySays("refunded");
  const second = await sweepOrphanedTopupCaptures();
  expect(second).toMatchObject({ mismatched: 0, closed: 1, recredited: 0 });
  expect(await state()).toEqual({
    status: "PENDING",
    closed: true,
    listed: 0,
    balance: 0,
    journals: 0,
  });

  readCapture.mockClear();
  await sweepOrphanedTopupCaptures();
  expect(readCapture).not.toHaveBeenCalled();
});
