/**
 * One approved payout of booking A's ₹1,200 and booking B's ₹2,400, an expert's or an organisation's, and what a test
 * reads of it. Import `harness-payout-mock-setup.ts` before it.
 */
import { expect } from "vitest";
import prisma from "../../../lib/prisma";
import {
  createOrgPayoutBatch,
  processOrgPayout,
} from "../../../lib/payments/payouts/org-payout-service";
import {
  createPayoutBatch,
  processPayoutById,
} from "../../../lib/payments/payouts/payout-service";
import { seedOrgWithExpert } from "../enterprise/harness-org";
import { HOUR_MS, seedHost, seedLearner } from "./harness";
import {
  approvedOrgPayout,
  mintApproved,
  seedReadyEarning,
  seedVerifiedAccount,
} from "./harness-payout-failures";
import { balancePaise, seedDebt } from "./harness-payouts";

export const A = 120_000;
export const B = 240_000;
const DEBT = 100_000;

/** What a cancelled claim leaves on the payout. */
const UNDONE = {
  status: "CANCELLED",
  tdsDeductedAt: null,
  debitAccountHash: null,
  sentFundAccountId: null,
  sendStartedAt: null,
};

/** The bookings' payments, and what the test reads of the payout that holds their pay. */
export interface Claim {
  a: string;
  b: string;
  payoutId: string;
  send: () => Promise<unknown>;
  payout: () => Promise<{ status: string; sendStartedAt: Date | null }>;
  /** Its money and dates are staged. */
  staged: () => Promise<boolean>;
  /** Its tax and the debt it recovered are given back. */
  undone: () => Promise<void>;
  shares: () => Promise<Record<"a" | "b", [string, string | null]>>;
  /** Mints the payee's next payout: its id, and the pay it covers before tax. */
  next: () => Promise<{ id: string; coversPaise: number }>;
}

/** An expert's two shares in one approved payout that takes back a ₹1,000 debt. */
export async function expertClaim(): Promise<Claim> {
  const { expertProfileId } = await seedHost();
  await seedVerifiedAccount(expertProfileId);
  await seedDebt(expertProfileId, DEBT);
  const share = async (paise: number) =>
    seedReadyEarning(expertProfileId, (await seedLearner()).userId, paise);
  const [a, b] = [await share(A), await share(B)];
  const { id, amountPaise } = await mintApproved(expertProfileId);
  expect(amountPaise).toBe(A + B);
  const payout = () => prisma.expertPayout.findUniqueOrThrow({ where: { id } });
  const of = async (earningId: string): Promise<[string, string | null]> => {
    const row = await prisma.expertEarnings.findUniqueOrThrow({
      where: { id: earningId },
    });
    return [row.status, row.payoutId];
  };
  return {
    a: a.paymentId,
    b: b.paymentId,
    payoutId: id,
    send: () => processPayoutById(id),
    payout,
    staged: async () => {
      const row = await payout();
      return row.tdsAmountPaise > 0 && row.dailyCapAdmittedAt !== null;
    },
    undone: async () => {
      expect(await payout()).toMatchObject({
        ...UNDONE,
        dailyCapAdmittedAt: null,
        tdsAmountPaise: 0,
        netAmountPaise: null,
      });
      expect(await balancePaise("EXPERT_RECEIVABLE", expertProfileId)).toBe(
        DEBT,
      );
    },
    shares: async () => ({ a: await of(a.id), b: await of(b.id) }),
    next: async () => {
      const { batchId } = await createPayoutBatch([expertProfileId]);
      const row = await prisma.expertPayout.findFirstOrThrow({
        where: { expertProfileId, batchId },
      });
      return { id: row.id, coversPaise: row.amountPaise };
    },
  };
}

/** The same two shares of an organisation. */
export async function orgClaim(): Promise<Claim> {
  const host = await seedHost();
  const { orgId } = await seedOrgWithExpert(host);
  const share = async (paise: number) => {
    // The expert's own share is not the subject: it waits.
    const expert = await seedReadyEarning(
      host.expertProfileId,
      (await seedLearner()).userId,
      paise,
    );
    await prisma.expertEarnings.update({
      where: { id: expert.id },
      data: { status: "PENDING", holdUntilAt: null },
    });
    return prisma.organizationEarnings.create({
      data: {
        organizationId: orgId,
        paymentId: expert.paymentId,
        grossAmountPaise: expert.grossAmountPaise,
        platformFeePaise: BigInt(0),
        orgSharePaise: BigInt(paise),
        expertSharePaise: BigInt(0),
        status: "READY",
        holdUntilAt: new Date(Date.now() - HOUR_MS),
      },
    });
  };
  const [a, b] = [await share(A), await share(B)];
  const id = await approvedOrgPayout(orgId);
  const payout = () =>
    prisma.organizationPayout.findUniqueOrThrow({ where: { id } });
  expect((await payout()).netPayoutPaise).toBe(A + B);
  const of = async (earningId: string): Promise<[string, string | null]> => {
    const row = await prisma.organizationEarnings.findUniqueOrThrow({
      where: { id: earningId },
    });
    return [row.status, row.orgPayoutId];
  };
  return {
    a: a.paymentId,
    b: b.paymentId,
    payoutId: id,
    send: () => processOrgPayout(id),
    payout,
    staged: async () => (await payout()).tdsDeductedAt !== null,
    undone: async () => expect(await payout()).toMatchObject(UNDONE),
    shares: async () => ({ a: await of(a.id), b: await of(b.id) }),
    next: async () => {
      const { payoutId } = await createOrgPayoutBatch(
        orgId,
        new Date(Date.now() - 90 * 24 * HOUR_MS),
        new Date(Date.now() + 24 * HOUR_MS),
      );
      const row = await prisma.organizationPayout.findUniqueOrThrow({
        where: { id: payoutId },
      });
      return { id: row.id, coversPaise: row.netPayoutPaise };
    },
  };
}
