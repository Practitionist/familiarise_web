/**
 * Wallet money from before the go-live moment, on Postgres: nothing spends it afterwards, a real top-up is spent as
 * always, a refund of a practice booking stays practice money, and an administrator's correction takes it out.
 */
import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";

const gateway = vi.hoisted(() => ({
  list: vi.fn(async () => [] as unknown[]),
  create: vi.fn(),
}));
vi.mock("next/server", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-webhook")>(
      "../booking/harness-webhook",
    )
  ).afterCollectorMock(),
);
vi.mock("../../../lib/payments/core/razorpay", async () => ({
  ...(
    await vi.importActual<typeof import("../booking/harness-webhook")>(
      "../booking/harness-webhook",
    )
  ).razorpayClientMock(),
  listRazorpayRefunds: gateway.list,
  createRazorpayRefund: gateway.create,
}));

import {
  adjustWallet,
  walletCredit,
} from "../../../lib/api/organizations/wallet";
import {
  bookTopUpRefund,
  refundRemainingWalletBalance,
} from "../../../lib/payments/operations/wallet-refund";
import { postLedgerTxn } from "../../../lib/payments/ledger/post";
import { practiceWalletPaise } from "../../../lib/payments/wallet-practice-money";
import prisma from "../../../lib/prisma";
import { seedLearner } from "../booking/harness";
import {
  creditedTopUp,
  expectWalletAgrees,
  RUPEE,
  seedOrg,
  spend,
  topUp,
  walletOf,
  type Org,
} from "./harness-receipt-disputes";

afterEach(() => {
  delete process.env.PAYMENTS_LIVE_FROM;
});

/** The moment is now: every row written so far is from before it, every later one from after it. */
async function goLiveNow() {
  await new Promise((resolve) => setTimeout(resolve, 5));
  const [{ now }] = await prisma.$queryRaw<
    Array<{ now: Date }>
  >`SELECT clock_timestamp() AS "now"`;
  process.env.PAYMENTS_LIVE_FROM = now.toISOString();
  await new Promise((resolve) => setTimeout(resolve, 5));
}

const left = (org: Org) => practiceWalletPaise(prisma, org.orgId);

/** A refund of a wallet booking paid at `capturedAt`, back into the wallet. */
async function refundBooking(org: Org, rupees: number, capturedAt: Date) {
  const { userId } = await seedLearner();
  const payment = await prisma.payment.create({
    data: {
      amountPaise: BigInt(rupees * RUPEE),
      originalAmountPaise: BigInt(rupees * RUPEE),
      paymentMethod: "NONE",
      paymentIntent: `wallet_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "SUCCEEDED",
      capturedAt,
      userId,
      organizationId: org.orgId,
      legs: {
        create: [{ source: "WALLET", amountPaise: BigInt(rupees * RUPEE) }],
      },
    },
  });
  await prisma.$transaction(async (tx) => {
    await walletCredit(tx, {
      billingAccountId: org.billingAccountId,
      amountPaise: rupees * RUPEE,
      reason: "REFUND",
    });
    await postLedgerTxn(tx, {
      idempotencyKey: `refund:${randomUUID()}`,
      kind: "REFUND",
      paymentId: payment.id,
      postings: [
        {
          account: { kind: "PLATFORM_FEE" },
          direction: "DEBIT",
          amountPaise: rupees * RUPEE,
        },
        {
          account: { kind: "WALLET", organizationId: org.orgId },
          direction: "CREDIT",
          amountPaise: rupees * RUPEE,
        },
      ],
    });
  });
}

it("spends a real top-up and never the practice money beside it", async () => {
  const org = await seedOrg("WALLET");
  await creditedTopUp(org, 10_000);
  await spend(org, 4_000);
  await goLiveNow();

  expect(await left(org)).toBe(6_000 * RUPEE);
  await expect(spend(org, 1)).rejects.toMatchObject({
    code: "WALLET_INSUFFICIENT_FUNDS",
  });
  await creditedTopUp(org, 1_000);
  await expect(spend(org, 1_001)).rejects.toThrow();
  await spend(org, 1_000);

  expect(await walletOf(org)).toBe(6_000 * RUPEE);
  expect(await left(org)).toBe(6_000 * RUPEE);
  await expectWalletAgrees(org);
});

it("keeps the refund of a practice booking as practice money, and the refund of a real one spendable", async () => {
  const org = await seedOrg("WALLET");
  const before = new Date();
  await goLiveNow();
  await refundBooking(org, 500, before);
  await refundBooking(org, 300, new Date());

  expect(await left(org)).toBe(500 * RUPEE);
  await expect(spend(org, 301)).rejects.toThrow();
  await spend(org, 300);
});

it("lets an administrator take the practice money out, after which the wallet is all real", async () => {
  const org = await seedOrg("WALLET");
  await creditedTopUp(org, 2_000);
  await goLiveNow();
  await creditedTopUp(org, 700);

  await prisma.$transaction((tx) =>
    adjustWallet(tx, {
      billingAccountId: org.billingAccountId,
      amountPaise: -2_000 * RUPEE,
      idempotencyKey: randomUUID(),
      description: "Practice money from before launch",
    }),
  );

  expect(await left(org)).toBe(0);
  await spend(org, 700);
  expect(await walletOf(org)).toBe(0);
  await expectWalletAgrees(org);
});

it("holds nothing while no moment is set", async () => {
  const org = await seedOrg("WALLET");
  await creditedTopUp(org, 100);
  expect(await left(org)).toBe(0);
  await spend(org, 100);
});

const adjust = (org: Org, rupees: number) =>
  prisma.$transaction((tx) =>
    adjustWallet(tx, {
      billingAccountId: org.billingAccountId,
      amountPaise: rupees * RUPEE,
      idempotencyKey: randomUUID(),
      description: "Correction",
    }),
  );
const refundTopUp = (org: Org, key: string, rupees: number) =>
  prisma.$transaction((tx) =>
    bookTopUpRefund(tx, {
      topUp: {
        billingAccountId: org.billingAccountId,
        amountPaise: rupees * RUPEE,
        clientIdempotencyKey: key,
      },
      refundId: `rfnd_${randomUUID()}`,
      amountPaise: rupees * RUPEE,
    }),
  );

it("lets go of a practice top-up that went back after the moment, so later money is free", async () => {
  const org = await seedOrg("WALLET");
  const { key } = await creditedTopUp(org, 100);
  await goLiveNow();
  await refundTopUp(org, key, 100);

  expect(await left(org)).toBe(0);
  await creditedTopUp(org, 100);
  await spend(org, 100);
});

it("keeps a correction of real money apart from practice money that comes later", async () => {
  const org = await seedOrg("WALLET");
  const before = new Date();
  await goLiveNow();
  await creditedTopUp(org, 300);
  await adjust(org, -300);
  await refundBooking(org, 100, before);

  expect(await left(org)).toBe(100 * RUPEE);
  await expect(spend(org, 1)).rejects.toThrow();
});

it("holds a top-up opened before the moment and credited after it", async () => {
  const org = await seedOrg("WALLET");
  const opened = await topUp(org, 100);
  await goLiveNow();
  await opened.confirm();

  expect(await left(org)).toBe(100 * RUPEE);
  await expect(spend(org, 1)).rejects.toThrow();
});

it("refunds a real top-up in full beside credit we granted before the moment, and never that credit", async () => {
  const org = await seedOrg("WALLET");
  await adjust(org, 100);
  await goLiveNow();
  const real = await creditedTopUp(org, 100);
  await adjust(org, 50);
  gateway.create.mockImplementation(async ({ amount }: { amount: number }) => ({
    refundId: `rfnd_${randomUUID()}`,
    amount,
    status: "SUCCEEDED",
  }));

  const run = await refundRemainingWalletBalance({
    billingAccountId: org.billingAccountId,
    reason: "Account closed",
  });

  expect(run.refunds).toMatchObject([
    { topUpId: real.id, amountPaise: 100 * RUPEE },
  ]);
  expect(await walletOf(org)).toBe(150 * RUPEE);
  await expectWalletAgrees(org);
});
