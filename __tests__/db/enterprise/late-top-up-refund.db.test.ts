/**
 * A payment that lands on an abandoned top-up after the organisation closed goes
 * back to the card, on real Postgres. Until the gateway has refunded all of it
 * the top-up stays uncredited and the sweep keeps trying, so a refund that
 * fails, or a crash at any step, leaves it owed and never sends it twice.
 */
import { beforeEach, expect, it, vi } from "vitest";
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
const createRefund = vi.hoisted(() => vi.fn());
const listRefunds = vi.hoisted(() => vi.fn());
const readCapture = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/payments/core/razorpay", async () => ({
  ...(await vi.importActual<
    typeof import("../../../lib/payments/core/razorpay")
  >("../../../lib/payments/core/razorpay")),
  createRazorpayRefund: (...a: unknown[]) => createRefund(...a),
  listRazorpayRefunds: (...a: unknown[]) => listRefunds(...a),
  readRazorpayPaymentCapture: (...a: unknown[]) => readCapture(...a),
}));

import { confirmTopUp } from "../../../lib/api/organizations/wallet";
import { handleOrgPaymentSuccess } from "../../../app/api/webhooks/utils";
import { AUDIT_ACTIONS } from "../../../lib/enterprise/audit-actions";
import { NOVU_WORKFLOWS } from "../../../lib/novu/workflows";
import { formatCurrencyAmount } from "../../../utils/formatting";
import { seedUser } from "../seed";
import { RefundError } from "../../../lib/payments/core/types";
import { sweepOrphanedTopupCaptures } from "../../../scripts/cleanup/sweep-orphaned-topup-captures";

const PAISE = 100_000;
type Refund = {
  refundId: string;
  amount: number;
  status: "SUCCEEDED" | "PENDING" | "FAILED";
  metadata: Record<string, string>;
};
/** What the gateway holds for the payment under test. */
let gateway: Refund[];
/** The order the payment under test was made on. */
let paymentOrderId: string;

beforeEach(() => {
  gateway = [];
  createRefund.mockReset();
  listRefunds.mockReset().mockImplementation(async () => [...gateway]);
  // Razorpay reports a payment refunded in full as `refunded`, which the sweep still books.
  readCapture.mockReset().mockImplementation(async function () {
    return {
      status: gateway.some((r) => r.status === "SUCCEEDED")
        ? "refunded"
        : "captured",
      amountPaise: PAISE,
      orderId: paymentOrderId,
    };
  });
});

const gatewayRefund = (
  status: Refund["status"],
  topUp: { id: string; billingAccountId: string },
): Refund => ({
  refundId: `rfnd_${randomUUID()}`,
  amount: PAISE,
  status,
  metadata: {
    walletRefundKey: `wallet-refund:${topUp.billingAccountId}:${topUp.id}`,
  },
});

async function abandonedTopUp(orgStatus: "ACTIVE" | "DEACTIVATED") {
  const org = await prisma.organization.create({
    data: {
      name: "Acme",
      slug: `db-tier-${randomUUID()}`,
      status: orgStatus,
    },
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
      amountPaise: BigInt(PAISE),
      status: "FAILED",
    },
  });
  paymentOrderId = topUp.gatewayOrderId!;
  const gatewayPaymentId = `pay_${randomUUID()}`;
  const capture = () =>
    confirmTopUp(prisma, {
      clientIdempotencyKey: topUp.clientIdempotencyKey,
      gatewayPaymentId,
      amountPaise: PAISE,
    });
  /** The sweep, ten minutes after the capture. */
  const sweep = async () => {
    await prisma.walletTopUp.update({
      where: { id: topUp.id },
      data: { capturedAt: new Date(Date.now() - 600_000) },
    });
    return sweepOrphanedTopupCaptures();
  };
  const state = async () => ({
    status: (
      await prisma.walletTopUp.findUniqueOrThrow({ where: { id: topUp.id } })
    ).status,
    balance: (
      await prisma.billingAccount.findUniqueOrThrow({
        where: { id: account.id },
      })
    ).walletBalancePaise,
    journals: (
      await prisma.ledgerTransaction.findMany({
        where: {
          OR: [
            { idempotencyKey: `topup:${topUp.clientIdempotencyKey}` },
            {
              idempotencyKey: {
                in: gateway.map((r) => `topup-refund:${r.refundId}`),
              },
            },
          ],
        },
        select: { kind: true },
      })
    )
      .map((t) => t.kind)
      .sort(),
  });
  /** The capture as the gateway's webhook delivers it. */
  const webhook = () =>
    handleOrgPaymentSuccess(
      {
        type: "credit_purchase",
        walletEntryOrderId: topUp.clientIdempotencyKey,
        organizationId: org.id,
        amountPaise: String(PAISE),
      },
      gatewayPaymentId,
      PAISE,
    );
  return { org, topUp, capture, webhook, sweep, state };
}

const RETURNED = {
  status: "CONFIRMED",
  balance: 0,
  journals: ["TOPUP", "TOPUP_REFUND"],
};

it("a refund the gateway refused is sent by the sweep, then never again", async () => {
  const { topUp, capture, sweep, state } = await abandonedTopUp("DEACTIVATED");
  createRefund.mockRejectedValueOnce(
    new RefundError("gateway down", "GATEWAY_ERROR", "RAZORPAY"),
  );

  expect(await capture()).toMatchObject({
    confirmed: false,
    lateCaptureRefund: { reason: "ACCOUNT_CLOSED", refundIssued: false },
  });
  expect(await state()).toMatchObject({ status: "FAILED", balance: 0 });

  createRefund.mockImplementation(async () => {
    const refund = gatewayRefund("SUCCEEDED", topUp);
    gateway.push(refund);
    return refund;
  });
  // Sent back to the card, so the run counts it as refunded, never as re-credited.
  expect(await sweep()).toMatchObject({ refundedToCard: 1, recredited: 0 });
  expect(await state()).toEqual(RETURNED);

  await capture();
  await sweep();
  expect(createRefund).toHaveBeenCalledTimes(2);
  // The sweep reports its failures once a run, so a retried send captures none of its own.
  expect(createRefund.mock.calls[0][0].failureReportedByCaller).toBe(true);
  // The retry of an answer we never got goes out under the same key.
  expect(
    createRefund.mock.calls.map(([request]) => request.idempotencyKey),
  ).toEqual([`wallet-refund_${topUp.id}`, `wallet-refund_${topUp.id}`]);
  expect(await state()).toEqual(RETURNED);
});

it("a refund the gateway made before we could book it is booked, not sent again", async () => {
  const { topUp, capture, sweep, state } = await abandonedTopUp("DEACTIVATED");
  // The reply was lost after the gateway made the refund.
  createRefund.mockImplementationOnce(async () => {
    gateway.push(gatewayRefund("SUCCEEDED", topUp));
    throw new RefundError("timeout", "TIMEOUT", "RAZORPAY");
  });

  await capture();
  await sweep();

  expect(createRefund).toHaveBeenCalledTimes(1);
  expect(await state()).toEqual(RETURNED);
});

it("a refund still pending is waited for; one that then fails is sent again under a new key", async () => {
  const { topUp, capture, sweep, state } = await abandonedTopUp("DEACTIVATED");
  createRefund.mockImplementationOnce(async () => {
    const refund = gatewayRefund("PENDING", topUp);
    gateway.push(refund);
    return refund;
  });

  expect(await capture()).toMatchObject({
    confirmed: false,
    lateCaptureRefund: { refundIssued: true },
  });
  expect(await sweep()).toMatchObject({ stillFailing: 0, recredited: 0 });
  expect(createRefund).toHaveBeenCalledTimes(1);
  expect(await state()).toMatchObject({ status: "FAILED", balance: 0 });

  gateway[0].status = "FAILED";
  createRefund.mockImplementationOnce(async () => {
    const refund = gatewayRefund("SUCCEEDED", topUp);
    gateway.push(refund);
    return refund;
  });
  await sweep();

  expect(createRefund.mock.calls[1][0].idempotencyKey).toBe(
    `wallet-refund_${topUp.id}_1`,
  );
  expect(await state()).toEqual(RETURNED);
});

it("a late payment someone already refunded at the gateway is not left in an open wallet", async () => {
  const { topUp, capture, state } = await abandonedTopUp("ACTIVE");
  gateway.push({ ...gatewayRefund("SUCCEEDED", topUp), metadata: {} });

  await capture();

  expect(createRefund).not.toHaveBeenCalled();
  expect(await state()).toEqual(RETURNED);
});

it("a late payment partly refunded at the gateway is credited less that refund, and says so", async () => {
  const { topUp, capture, state } = await abandonedTopUp("ACTIVE");
  const REFUNDED = 30_000;
  gateway.push({
    ...gatewayRefund("SUCCEEDED", topUp),
    amount: REFUNDED,
    metadata: {},
  });

  expect(await capture()).toMatchObject({
    confirmed: true,
    refundedPaise: REFUNDED,
  });

  expect(createRefund).not.toHaveBeenCalled();
  expect(await state()).toEqual({
    status: "CONFIRMED",
    balance: PAISE - REFUNDED,
    journals: ["TOPUP", "TOPUP_REFUND"],
  });
});

it("tells the owners what reached the wallet when a late payment was partly refunded first", async () => {
  const { org, topUp, webhook } = await abandonedTopUp("ACTIVE");
  const owner = await seedUser();
  await prisma.orgMembership.create({
    data: {
      organizationId: org.id,
      userId: owner.userId,
      role: "OWNER",
      status: "ACTIVE",
    },
  });
  gateway.push({
    ...gatewayRefund("SUCCEEDED", topUp),
    amount: 30_000,
    metadata: {},
  });

  await webhook();

  const audit = await prisma.orgAuditLog.findFirstOrThrow({
    where: {
      organizationId: org.id,
      action: AUDIT_ACTIONS.WALLET.WALLET_TOPUP_CONFIRMED,
    },
  });
  expect(audit.description).toBe(
    `Top-up confirmed: ₹700, after ${formatCurrencyAmount(30_000, "INR")} of the ${formatCurrencyAmount(PAISE, "INR")} payment was refunded to the card`,
  );
  const bell = await prisma.notificationOutbox.findFirstOrThrow({
    where: {
      workflowId: NOVU_WORKFLOWS.ORG_WALLET_TOPUP_CONFIRMED,
      recipients: { has: owner.userId },
    },
  });
  expect(bell.payload).toMatchObject({ amountPaise: 70_000 });
});

it.each([
  ["someone refunded all of it at the gateway first", "ACTIVE", true],
  ["the organisation is closed", "DEACTIVATED", false],
] as const)(
  "a late payment that reached no wallet because %s: the audit row says so once, and no owner is told of a top-up",
  async (_why, orgStatus, refundedFirst) => {
    const { org, topUp, webhook } = await abandonedTopUp(orgStatus);
    const owner = await seedUser();
    await prisma.orgMembership.create({
      data: {
        organizationId: org.id,
        userId: owner.userId,
        role: "OWNER",
        status: "ACTIVE",
      },
    });
    if (refundedFirst)
      gateway.push({ ...gatewayRefund("SUCCEEDED", topUp), metadata: {} });
    else
      createRefund.mockImplementationOnce(async () => {
        const refund = gatewayRefund("SUCCEEDED", topUp);
        gateway.push(refund);
        return refund;
      });

    await webhook();

    const audit = await prisma.orgAuditLog.findFirstOrThrow({
      where: {
        organizationId: org.id,
        action: AUDIT_ACTIONS.WALLET.WALLET_TOPUP_CONFIRMED,
      },
    });
    expect(audit.description.match(/refunded to the card/g)).toHaveLength(1);
    expect(
      await prisma.notificationOutbox.count({
        where: {
          workflowId: NOVU_WORKFLOWS.ORG_WALLET_TOPUP_CONFIRMED,
          recipients: { has: owner.userId },
        },
      }),
    ).toBe(0);
  },
);

it("a late payment to an open wallet is credited", async () => {
  const { capture, state } = await abandonedTopUp("ACTIVE");

  expect(await capture()).toMatchObject({ confirmed: true });

  expect(createRefund).not.toHaveBeenCalled();
  expect(await state()).toEqual({
    status: "CONFIRMED",
    balance: PAISE,
    journals: ["TOPUP"],
  });
});

it("a refund still pending is waited for even after the organisation reopens", async () => {
  const { topUp, capture, sweep, state } = await abandonedTopUp("DEACTIVATED");
  createRefund.mockImplementationOnce(async () => {
    const refund = gatewayRefund("PENDING", topUp);
    gateway.push(refund);
    return refund;
  });
  await capture();
  const { billingAccount } = await prisma.walletTopUp.findUniqueOrThrow({
    where: { id: topUp.id },
    select: { billingAccount: { select: { ownerOrgId: true } } },
  });
  await prisma.organization.update({
    where: { id: billingAccount.ownerOrgId },
    data: { status: "ACTIVE" },
  });

  await sweep();

  expect(createRefund).toHaveBeenCalledTimes(1);
  expect(await state()).toMatchObject({ status: "FAILED", balance: 0 });

  gateway[0].status = "SUCCEEDED";
  await sweep();
  expect(await state()).toEqual(RETURNED);
});
