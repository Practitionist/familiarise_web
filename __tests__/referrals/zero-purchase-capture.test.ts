/**
 * A ₹0 purchase never qualifies a referral or owns a buyer relationship, even
 * when the programme's minimum order is zero: no cash, no reward.
 */
import { expect, it, vi } from "vitest";
vi.mock("@/lib/referrals/program-config", () => ({
  readReferralProgramConfig: vi.fn(async function () {
    return {
      version: 1,
      qualifyWindowDays: 30,
      minOrderPaise: 0,
      referrerRewardPaise: 10_000,
    };
  }),
  recordBudgetSpend: vi.fn(async () => undefined),
}));

import type { Tx } from "@/lib/prisma";
import { recordReferralCapture } from "@/lib/referrals/capture";

function fakeTx(cardLegsPaise: number[], sessionsSold: number[] = []) {
  const seat = vi.fn(async function () {
    return { sessionsSold };
  });
  const tx = {
    payment: {
      findUnique: vi.fn(async function () {
        return {
          id: "pay_1",
          userId: "buyer",
          paymentStatus: "SUCCEEDED",
          appointmentId: "appt_1",
          attributionSource: "CONSUMER_REFERRAL",
          attributionReferralId: "ref_1",
          welcomeDiscountPaise: 0,
          legs: cardLegsPaise.map((amountPaise) => ({ amountPaise })),
        };
      }),
    },
    expertProfile: {
      findUnique: vi.fn(async function () {
        return { userId: "expert" };
      }),
    },
    appointmentParticipant: { findFirst: seat },
    appointmentOccurrence: {
      findFirst: vi.fn(async function (_args: { where: object }) {
        return { id: "occ_1" };
      }),
    },
    referral: {
      findUnique: vi.fn(async function () {
        return {
          id: "ref_1",
          referralCode: { userId: "referrer" },
        };
      }),
      updateMany: vi.fn(async function () {
        return { count: 1 };
      }),
    },
    referralCredit: {
      updateMany: vi.fn(async function () {
        return { count: 0 };
      }),
      createMany: vi.fn(async function () {
        return { count: 1 };
      }),
    },
    expertCustomerRelationship: {
      createMany: vi.fn(async function () {
        return { count: 1 };
      }),
    },
  };
  return tx;
}

const asTx = (tx: ReturnType<typeof fakeTx>) => tx as unknown as Tx;

it("a ₹0 referred purchase credits no reward and owns no relationship", async () => {
  const tx = fakeTx([]);
  await recordReferralCapture(asTx(tx), {
    paymentId: "pay_1",
    expertProfileId: "cp_1",
  });
  expect(tx.referral.updateMany).not.toHaveBeenCalled();
  expect(tx.referralCredit.createMany).not.toHaveBeenCalled();
  expect(tx.referralCredit.updateMany).not.toHaveBeenCalled();
  expect(tx.expertCustomerRelationship.createMany).not.toHaveBeenCalled();
});

it("a paid referred purchase still qualifies the referral", async () => {
  const tx = fakeTx([50_000]);
  await recordReferralCapture(asTx(tx), {
    paymentId: "pay_1",
    expertProfileId: "cp_1",
  });
  expect(tx.referralCredit.createMany).toHaveBeenCalledTimes(1);
  expect(tx.expertCustomerRelationship.createMany).toHaveBeenCalledTimes(1);
});

it("a late class buyer's referral waits for the first session their seat bought", async () => {
  const tx = fakeTx([50_000], [4, 5, 6]);
  await recordReferralCapture(asTx(tx), {
    paymentId: "pay_1",
    expertProfileId: "cp_1",
  });
  expect(
    tx.appointmentOccurrence.findFirst.mock.calls[0][0].where,
  ).toMatchObject({ appointmentId: "appt_1", ordinal: { in: [4, 5, 6] } });
});
