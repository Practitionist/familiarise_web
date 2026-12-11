import { randomBytes } from "node:crypto";

import type { Tx } from "@/lib/prisma";

/**
 * Whether a tax record names the expert or will: an earning, payout or TDS row, or money taken for
 * their work and not given back, whose earning is still to be posted.
 */
async function hasTaxHistory(tx: Tx, userId: string): Promise<boolean> {
  const own = { expertProfile: { userId } };
  const counts = await Promise.all([
    tx.expertEarnings.count({ where: own }),
    tx.organizationEarnings.count({ where: own }),
    tx.expertPayout.count({ where: own }),
    tx.tDSRecord.count({ where: own }),
    tx.tdsAdjustment.count({ where: own }),
    tx.payment.count({
      where: {
        paymentStatus: "SUCCEEDED",
        refunds: { none: {} },
        appointment: {
          participants: {
            some: { userId, role: { in: ["EXPERT", "COLLABORATOR"] } },
          },
        },
      },
    }),
    tx.digitalProductPurchase.count({
      where: { product: own, status: "SUCCEEDED", amountPaise: { gt: 0 } },
    }),
  ]);
  return counts.some((count) => count > 0);
}

/** In the scrub transaction: deletes the expert's PAN, GSTIN and Udyam number unless a tax record needs them. */
export async function scrubTaxIdentityTx(
  tx: Tx,
  userId: string,
): Promise<void> {
  if (await hasTaxHistory(tx, userId)) return;
  await tx.expertTaxInfo.deleteMany({ where: { expertProfile: { userId } } });
  await tx.expertProfile.updateMany({
    where: { userId },
    data: { udyamNumber: null },
  });
}

/**
 * In the scrub transaction: switches the person's referral code off and replaces it, because it
 * is made from their name. An unused one goes; one that a referral or reward points at stays.
 */
export async function retireReferralCodeTx(
  tx: Tx,
  userId: string,
): Promise<void> {
  await tx.referralCode.deleteMany({
    where: { userId, referrals: { none: {} }, totalEarnedPaise: 0 },
  });
  await tx.referralCode.updateMany({
    where: { userId },
    data: {
      code: `ERASED${randomBytes(10).toString("hex").toUpperCase()}`,
      customCode: null,
      isActive: false,
    },
  });
}
