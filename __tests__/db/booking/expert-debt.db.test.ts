/**
 * An expert's debt on real Postgres: every later payout pays it first, keeping ₹250 and the most TDS the
 * payout could carry, and no debt stops payouts; an administrator records a bank repayment under its UTR or
 * writes a debt off, never past what is owed, with one administrator or, above ₹25,000 with two active,
 * a second one; a payout that fails after a write-off owes its released recovery again.
 */
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { postLedgerTxn } from "../../../lib/payments/ledger/post";
import { openPayoutControlsForSuite } from "./harness-payout-controls";
import { balancePaise, seedCompletedPayout } from "./harness-payouts";

jest.mock("../../../lib/redis", () => ({
  ...jest.requireActual("../../../lib/redis"),
  acquireLock: jest.fn(async () => "tok"),
  releaseLock: jest.fn(async () => undefined),
  isMockRedis: jest.fn(() => false),
  checkRedisHealth: jest.fn(async () => true),
}));
jest.mock("../../../lib/feature-flags", () => ({
  ...jest.requireActual("../../../lib/feature-flags"),
  ENABLE_LIVE_PAYOUTS: true,
}));
jest.mock("../../../lib/payments/payouts/balance-preflight", () => ({
  __esModule: true,
  assertPayoutBalance: jest.fn(async () => ({ ok: true })),
}));
const createPayout = jest.fn();
jest.mock("../../../lib/payments/payouts/razorpay-payouts", () => ({
  ...jest.requireActual("../../../lib/payments/payouts/razorpay-payouts"),
  isRazorpayPayoutsConfigured: () => true,
  resolveRazorpayXCredentials: () => ({ keyId: "k", keySecret: "s" }),
  getRazorpayPayoutsService: () => ({
    listPayouts: jest.fn(async () => ({ entity: "collection", items: [] })),
    createPayout: (...a: unknown[]) => createPayout(...a),
    fetchPayout: jest.fn(),
    determinePayoutMode: () => "IMPS",
    generateIdempotencyKey: (id: string) => `idem_${id}`,
  }),
}));

import { checkPayoutEligibility } from "../../../lib/payments/payouts/payout-service";
import { outstandingClawbackPaise } from "../../../lib/payments/payouts/clawback-recovery";
import {
  deliverFailure,
  mintApproved,
  seedPayee,
  seedReadyEarning,
  send,
} from "./harness-payout-failures";

let savedDebitAccount: string | undefined;
beforeAll(() => {
  savedDebitAccount = process.env.RAZORPAYX_ACCOUNT_NUMBER;
  process.env.RAZORPAYX_ACCOUNT_NUMBER = "2323230011112222";
});
afterAll(() => {
  if (savedDebitAccount === undefined)
    delete process.env.RAZORPAYX_ACCOUNT_NUMBER;
  else process.env.RAZORPAYX_ACCOUNT_NUMBER = savedDebitAccount;
});
beforeEach(() => {
  jest.clearAllMocks();
  createPayout.mockImplementation(async () => ({
    id: `pout_${randomUUID()}`,
    status: "processing",
  }));
});
openPayoutControlsForSuite();

/** A refund after payout left the expert owing `paise`: the clawback journal against an old payout. */
async function seedDebt(expertProfileId: string, paise: number) {
  const paidPayoutId = await seedCompletedPayout(expertProfileId, paise);
  await postLedgerTxn(prisma, {
    idempotencyKey: `clawback:rfnd_dbtier_${randomUUID()}:${paidPayoutId}`,
    kind: "PAYOUT",
    payoutId: paidPayoutId,
    postings: [
      {
        account: { kind: "EXPERT_RECEIVABLE", expertProfileId },
        direction: "DEBIT",
        amountPaise: paise,
      },
      {
        account: { kind: "EXPERT_PAYABLE", expertProfileId },
        direction: "CREDIT",
        amountPaise: paise,
      },
    ],
  });
}

/** A verified PAN of an individual, so 194-O withholds at most 0.1% of the gross. */
async function seedVerifiedPan(expertProfileId: string) {
  await prisma.expertTaxInfo.create({
    data: {
      expertProfileId,
      panEncrypted: Buffer.from("dbtier-pan"),
      panLast4: "234F",
      isPanVerified: true,
      taxEntityType: "INDIVIDUAL",
    },
  });
}

const owed = (expertProfileId: string) =>
  outstandingClawbackPaise(prisma, { rail: "CONSULTANT", expertProfileId });

describe("recovery from later payouts", () => {
  it("₹15,000 owed and a ₹6,000 payout: ₹5,744 goes to the debt and the payout keeps ₹256 (₹250 and the most TDS it could carry)", async () => {
    const { host, buyer } = await seedPayee();
    await seedVerifiedPan(host.expertProfileId);
    await seedDebt(host.expertProfileId, 1_500_000);
    // The sale gross equals the share here, so the TDS bound is 0.1% of ₹6,000: ₹6.
    const earning = await seedReadyEarning(
      host.expertProfileId,
      buyer.userId,
      600_000,
    );
    await prisma.expertEarnings.update({
      where: { id: earning.id },
      data: { grossAmountPaise: BigInt(600_000), platformFeePaise: BigInt(0) },
    });

    const payout = await mintApproved(host.expertProfileId);

    expect(payout.amountPaise).toBe(600_000);
    const recovery = await prisma.ledgerTransaction.findUniqueOrThrow({
      where: { idempotencyKey: `clawback-recovery:${payout.id}` },
      select: { entries: { select: { direction: true, amountPaise: true } } },
    });
    expect(
      recovery.entries.find((e) => e.direction === "DEBIT")?.amountPaise,
    ).toBe(574_400);
    expect(await owed(host.expertProfileId)).toBe(925_600);

    // The send moves the rest, never less than ₹250.
    await send(payout.id, createPayout);
    const sentAmount = (createPayout.mock.calls[0][0] as { amount: number })
      .amount;
    expect(sentAmount).toBeGreaterThanOrEqual(25_000);
    expect(sentAmount).toBeLessThanOrEqual(600_000 - 574_400);
  });

  it("an expert owing more than ₹10,000 is still paid out, and eligibility never names a recovery pause", async () => {
    const { host, buyer } = await seedPayee();
    await seedDebt(host.expertProfileId, 2_000_000);
    await seedReadyEarning(host.expertProfileId, buyer.userId, 600_000);

    expect((await checkPayoutEligibility(host.expertProfileId)).reason).toBe(
      null,
    );
    const payout = await mintApproved(host.expertProfileId);
    expect(payout.amountPaise).toBe(600_000);
    expect(await owed(host.expertProfileId)).toBeLessThan(2_000_000);
  });

  it("a failed payout releases its recovery: the expert owes it again", async () => {
    const { host, buyer } = await seedPayee();
    await seedDebt(host.expertProfileId, 1_500_000);
    await seedReadyEarning(host.expertProfileId, buyer.userId, 600_000);
    const payout = await mintApproved(host.expertProfileId);
    const providerPayoutId = await send(payout.id, createPayout);
    expect(await owed(host.expertProfileId)).toBeLessThan(1_500_000);

    await deliverFailure(providerPayoutId, { code: "imps_not_allowed" });

    expect(await owed(host.expertProfileId)).toBe(1_500_000);
    expect(await balancePaise("EXPERT_RECEIVABLE", host.expertProfileId)).toBe(
      1_500_000,
    );
  });
});
