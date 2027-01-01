/**
 * A top-up whose capture does not match it is never credited, and once Razorpay reports that
 * capture refunded in full the sweep closes it, on real Postgres: it leaves Stuck work and is
 * not read again, and the wallet and ledger never see it. A capture is read at any age, so one
 * older than 30 days is still credited, or closed once refunded.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";

vi.mock("../../../lib/cron/with-cron-lock", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/cron/with-cron-lock")>(
    "../../../lib/cron/with-cron-lock",
  )),
  withCronLock: (
    await vi.importActual<typeof import("../../fixtures/lock-mocks")>(
      "../../fixtures/lock-mocks",
    )
  ).runWithLease,
}));
const readCapture = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/payments/core/razorpay", async () => ({
  ...(await vi.importActual<
    typeof import("../../../lib/payments/core/razorpay")
  >("../../../lib/payments/core/razorpay")),
  readRazorpayPaymentCapture: (...a: unknown[]) => readCapture(...a),
}));

import { uncreditedTopUpWhere } from "../../../lib/backoffice/queue-predicates";
import { sweepOrphanedTopupCaptures } from "../../../scripts/cleanup/sweep-orphaned-topup-captures";

/** ₹1,000.00 authorised; the gateway took ₹100.00. */
const AUTHORISED = 100_000;
const CAPTURED = 10_000;
const TEN_MINUTES = 600_000;
const FORTY_FIVE_DAYS = 45 * 24 * 3_600_000;

async function capturedTopUp(
  capturedAgoMs: number,
  capturedPaise: number = CAPTURED,
  createdAt: Date = new Date(),
) {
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
      capturedAt: new Date(Date.now() - capturedAgoMs),
      createdAt,
    },
  });
  const gatewaySays = (status: "captured" | "refunded") =>
    readCapture.mockImplementation(async function () {
      return {
        status,
        amountPaise: capturedPaise,
        orderId: topUp.gatewayOrderId,
      };
    });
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

beforeEach(() => void readCapture.mockReset());
afterEach(() => void vi.unstubAllEnvs());

it.each([
  ["ten minutes", TEN_MINUTES],
  ["45 days", FORTY_FIVE_DAYS],
])(
  "captured %s ago, stays open while captured, closes once refunded in full, and is not read again",
  async (_age, capturedAgoMs) => {
    const { gatewaySays, state } = await capturedTopUp(capturedAgoMs);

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
  },
);

it("credits a matching capture taken 45 days ago", async () => {
  const { gatewaySays, state } = await capturedTopUp(
    FORTY_FIVE_DAYS,
    AUTHORISED,
  );

  gatewaySays("captured");
  const run = await sweepOrphanedTopupCaptures();
  expect(run).toMatchObject({ mismatched: 0, recredited: 1 });
  expect(await state()).toEqual({
    status: "CONFIRMED",
    closed: false,
    listed: 0,
    balance: AUTHORISED,
    journals: 1,
  });
});

it("stops reading a top-up opened on test keys once the go-live moment has passed", async () => {
  const { gatewaySays } = await capturedTopUp(
    FORTY_FIVE_DAYS,
    AUTHORISED,
    new Date(Date.now() - FORTY_FIVE_DAYS),
  );
  gatewaySays("captured");

  vi.stubEnv("PAYMENTS_LIVE_FROM", "2026-12-31T00:00:00+05:30");
  await sweepOrphanedTopupCaptures();
  expect(readCapture).not.toHaveBeenCalled();

  // A moment still to come changes nothing: the test keys are in.
  vi.stubEnv("PAYMENTS_LIVE_FROM", "2099-01-01T00:00:00+05:30");
  expect(await sweepOrphanedTopupCaptures()).toMatchObject({ recredited: 1 });
});
