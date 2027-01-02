/**
 * A top-up attempt's idempotency key replays its order on Postgres: a second
 * POST with the same key answers the same top-up and order and mints nothing,
 * and once that top-up is no longer pending the key is refused with
 * TOPUP_NOT_PENDING so the client starts a new attempt.
 */
import { beforeEach, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";

import prisma from "../../lib/prisma";
import { runAsRegisteredPlatform } from "../fixtures/gst-registered";
import {
  expectOrderTimeoutAnswer,
  orderTimedOut,
} from "../fixtures/order-timeout";

vi.mock("../../lib/auth-helpers", async () => ({
  ...(await vi.importActual<typeof import("../../lib/auth-helpers")>(
    "../../lib/auth-helpers",
  )),
  requireOrgAccess: vi.fn(async function () {
    return { member: { id: "member-1" } };
  }),
}));
const mockCreateOrder = vi.hoisted(() => vi.fn());
vi.mock("../../lib/payments/core/razorpay", async () => ({
  ...(await vi.importActual<typeof import("../../lib/payments/core/razorpay")>(
    "../../lib/payments/core/razorpay",
  )),
  createRazorpayOrder: (...a: unknown[]) => mockCreateOrder(...a),
}));

import { handleOrgPaymentSuccess } from "../../app/api/webhooks/utils";
import { sanitizeRazorpayNotes } from "../../lib/payments/core/razorpay";
import { POST as initiate } from "../../app/api/organizations/[orgId]/billing-account/wallet/top-ups/route";

runAsRegisteredPlatform();

/** An active organisation funded from its wallet. */
async function seedWalletOrg() {
  const orgId = randomUUID();
  const account = await prisma.billingAccount.create({
    data: {
      ownerOrgId: orgId,
      billingEmail: "finance@example.test",
      fundingSource: "WALLET",
      walletBalancePaise: 0,
    },
  });
  await prisma.organization.create({
    data: {
      id: orgId,
      name: `Org ${orgId.slice(0, 6)}`,
      slug: `org-${orgId}`,
      status: "ACTIVE",
      billingAccountId: account.id,
    },
  });
  return { orgId, billingAccountId: account.id };
}

const send = (orgId: string, body: Record<string, unknown>) =>
  initiate(
    new NextRequest(
      `http://localhost/api/organizations/${orgId}/billing-account/wallet/top-ups`,
      { method: "POST", body: JSON.stringify(body) },
    ),
    { params: Promise.resolve({ orgId }) },
  );

async function post(orgId: string, body: Record<string, unknown>) {
  const response = await send(orgId, body);
  return { status: response.status, body: await response.json() };
}

beforeEach(() => {
  mockCreateOrder.mockReset();
  let minted = 0;
  mockCreateOrder.mockImplementation(async function () {
    return {
      id: `order_replay${++minted}${randomUUID().slice(0, 6)}`,
    };
  });
});

it("a second ₹1,500 initiation with the same key answers the same order and mints nothing", async () => {
  const { orgId, billingAccountId } = await seedWalletOrg();
  const clientIdempotencyKey = randomUUID();

  const first = await post(orgId, {
    amountPaise: 150_000,
    clientIdempotencyKey,
  });
  const second = await post(orgId, {
    amountPaise: 150_000,
    clientIdempotencyKey,
  });

  expect(first.status).toBeLessThan(300);
  expect(second).toMatchObject({
    status: 200,
    body: {
      topUpId: clientIdempotencyKey,
      razorpayOrderId: first.body.razorpayOrderId,
      amountPaise: 150_000,
      reused: true,
    },
  });
  expect(mockCreateOrder).toHaveBeenCalledTimes(1);
  expect(await prisma.walletTopUp.count({ where: { billingAccountId } })).toBe(
    1,
  );
}, 30_000);

it("the notes the route sends to the gateway credit the wallet when they come back with the capture", async () => {
  const { orgId, billingAccountId } = await seedWalletOrg();
  await post(orgId, {
    amountPaise: 150_000,
    clientIdempotencyKey: randomUUID(),
  });
  const { metadata, amount } = mockCreateOrder.mock.calls[0][0];

  await handleOrgPaymentSuccess(
    sanitizeRazorpayNotes(metadata) ?? {},
    `pay_${randomUUID().slice(0, 12)}`,
    amount,
  );

  expect(
    await prisma.billingAccount.findUniqueOrThrow({
      where: { id: billingAccountId },
      select: { walletBalancePaise: true },
    }),
  ).toMatchObject({ walletBalancePaise: 150_000 });
}, 30_000);

it("refuses the key once its top-up is no longer pending", async () => {
  const { orgId, billingAccountId } = await seedWalletOrg();
  const clientIdempotencyKey = randomUUID();
  await post(orgId, { amountPaise: 150_000, clientIdempotencyKey });
  await prisma.walletTopUp.updateMany({
    where: { clientIdempotencyKey },
    data: { status: "CONFIRMED" },
  });

  const replay = await post(orgId, {
    amountPaise: 150_000,
    clientIdempotencyKey,
  });

  expect(replay).toMatchObject({
    status: 409,
    body: { code: "TOPUP_NOT_PENDING" },
  });
  expect(mockCreateOrder).toHaveBeenCalledTimes(1);
  expect(await prisma.walletTopUp.count({ where: { billingAccountId } })).toBe(
    1,
  );
}, 30_000);

it("two concurrent initiations with one key leave one order on the row", async () => {
  const { orgId, billingAccountId } = await seedWalletOrg();
  const clientIdempotencyKey = randomUUID();
  // Both mints are in flight together, so each request can see the other's claim.
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let minted = 0;
  mockCreateOrder.mockImplementation(async () => {
    const id = `order_race${++minted}${randomUUID().slice(0, 6)}`;
    if (minted === 2) release();
    await gate;
    return { id };
  });
  setTimeout(() => release(), 2_000);

  const answers = await Promise.all([
    post(orgId, { amountPaise: 150_000, clientIdempotencyKey }),
    post(orgId, { amountPaise: 150_000, clientIdempotencyKey }),
  ]);

  const rows = await prisma.walletTopUp.findMany({
    where: { billingAccountId },
    select: { gatewayOrderId: true },
  });
  expect(rows).toHaveLength(1);
  expect(rows[0].gatewayOrderId).toMatch(/^order_race/);
  const served = answers.filter((a) => a.status < 300);
  expect(served.length).toBeGreaterThan(0);
  for (const answer of served) {
    expect(answer.body.razorpayOrderId).toBe(rows[0].gatewayOrderId);
  }
}, 30_000);

/** A placeholder whose claimant stamped no order, claimed `ageMs` ago. */
async function seedClaimedPlaceholder(ageMs: number) {
  const { orgId, billingAccountId } = await seedWalletOrg();
  const clientIdempotencyKey = randomUUID();
  await prisma.walletTopUp.create({
    data: {
      billingAccountId,
      clientIdempotencyKey,
      amountPaise: 150_000,
      orderMintClaimId: randomUUID(),
      orderMintClaimedAt: new Date(Date.now() - ageMs),
    },
  });
  return { orgId, billingAccountId, clientIdempotencyKey };
}

it("a retry does not take over a claim younger than two minutes", async () => {
  const { orgId, billingAccountId, clientIdempotencyKey } =
    await seedClaimedPlaceholder(10_000);

  const replay = await post(orgId, {
    amountPaise: 150_000,
    clientIdempotencyKey,
  });

  expect(replay).toMatchObject({
    status: 409,
    body: { code: "TOPUP_IN_PROGRESS" },
  });
  expect(mockCreateOrder).not.toHaveBeenCalled();
  const row = await prisma.walletTopUp.findFirstOrThrow({
    where: { billingAccountId },
    select: { gatewayOrderId: true },
  });
  expect(row.gatewayOrderId).toBeNull();
}, 30_000);

it("exactly one of two concurrent retries takes over a stale claim", async () => {
  const { orgId, billingAccountId, clientIdempotencyKey } =
    await seedClaimedPlaceholder(3 * 60_000);

  const answers = await Promise.all([
    post(orgId, { amountPaise: 150_000, clientIdempotencyKey }),
    post(orgId, { amountPaise: 150_000, clientIdempotencyKey }),
  ]);

  // The loser either waits out the live claim (409) or replays the order the
  // winner already stamped (200); either way one order is minted and named.
  expect(mockCreateOrder).toHaveBeenCalledTimes(1);
  const rows = await prisma.walletTopUp.findMany({
    where: { billingAccountId },
    select: { gatewayOrderId: true },
  });
  expect(rows).toHaveLength(1);
  expect(rows[0].gatewayOrderId).toMatch(/^order_/);
  const served = answers.filter((a) => a.status < 300);
  expect(served.length).toBeGreaterThan(0);
  for (const answer of served) {
    expect(answer.body.razorpayOrderId).toBe(rows[0].gatewayOrderId);
  }
  for (const answer of answers.filter((a) => a.status >= 300)) {
    expect(answer).toMatchObject({
      status: 409,
      body: { code: "TOPUP_IN_PROGRESS" },
    });
  }
}, 30_000);

it("an order the gateway never answers for is refused with a retry, and the same key then starts again", async () => {
  const { orgId, billingAccountId } = await seedWalletOrg();
  const clientIdempotencyKey = randomUUID();
  const body = { amountPaise: 150_000, clientIdempotencyKey };
  const rows = () =>
    prisma.walletTopUp.findMany({
      where: { billingAccountId },
      select: { gatewayOrderId: true },
    });
  mockCreateOrder.mockRejectedValueOnce(orderTimedOut());

  await expectOrderTimeoutAnswer(await send(orgId, body));
  // The row this request made is gone, so nothing unpaid is left on the wallet.
  expect(await rows()).toEqual([]);

  expect((await post(orgId, body)).status).toBeLessThan(300);
  expect(await rows()).toEqual([
    { gatewayOrderId: expect.stringMatching(/^order_/) },
  ]);
}, 30_000);

it("a retry that takes over a dead request's row hands its claim back when its own order gets no answer", async () => {
  const { orgId, billingAccountId } = await seedWalletOrg();
  const clientIdempotencyKey = randomUUID();
  await prisma.walletTopUp.create({
    data: {
      billingAccountId,
      amountPaise: 150_000,
      clientIdempotencyKey,
      status: "PENDING",
    },
  });
  mockCreateOrder.mockRejectedValueOnce(orderTimedOut());

  await expectOrderTimeoutAnswer(
    await send(orgId, { amountPaise: 150_000, clientIdempotencyKey }),
  );

  expect(
    await prisma.walletTopUp.findMany({
      where: { billingAccountId },
      select: { status: true, orderMintClaimId: true, gatewayOrderId: true },
    }),
  ).toEqual([
    { status: "PENDING", orderMintClaimId: null, gatewayOrderId: null },
  ]);
}, 30_000);
