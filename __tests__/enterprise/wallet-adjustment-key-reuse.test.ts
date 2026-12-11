/**
 * @jest-environment node
 */

// Invariant: an ops wallet adjustment key replayed with the same signed amount is a no-op, and one
// replayed with any other amount is refused as WALLET_ADJUSTMENT_KEY_REUSED, through the real ledger poster.

jest.mock("@/lib/observability/report", () => ({
  reportSentryError: jest.fn(),
  reportSentryMessage: jest.fn(),
}));

import {
  adjustWallet,
  WalletAdjustmentKeyReusedError,
} from "@/lib/api/organizations/wallet";
import { ledgerAccountId } from "@/lib/payments/ledger/post";
import type { Tx } from "@/lib/prisma";

/** The journal `adjustWallet` stored for a ₹7 credit under key k1: Dr PLATFORM_PROMO / Cr WALLET. */
const storedCredit = {
  id: "ltxn_adj",
  kind: "WALLET_ADJUSTMENT",
  paymentId: null,
  invoiceId: null,
  payoutId: null,
  entries: [
    {
      accountId: ledgerAccountId({ kind: "PLATFORM_PROMO" }),
      direction: "DEBIT",
      amountPaise: 700,
    },
    {
      accountId: ledgerAccountId({ kind: "WALLET", organizationId: "org_1" }),
      direction: "CREDIT",
      amountPaise: 700,
    },
  ],
};

function txWithStoredAdjustment() {
  return {
    billingAccount: {
      findUniqueOrThrow: jest
        .fn()
        .mockResolvedValue({ ownerOrgId: "org_1", walletBalancePaise: 700 }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    ledgerAccount: { createMany: jest.fn() },
    ledgerTransaction: {
      findUnique: jest.fn().mockResolvedValue(storedCredit),
      create: jest.fn(),
    },
    ledgerEntry: {
      findFirst: jest
        .fn()
        .mockResolvedValue({ direction: "CREDIT", amountPaise: 700 }),
    },
  };
}

const adjust = (tx: unknown, amountPaise: number) =>
  adjustWallet(tx as Tx, {
    billingAccountId: "ba_1",
    amountPaise,
    idempotencyKey: "k1",
    description: "operator correction, retried",
  });

it("replays the same signed amount without moving the cache", async () => {
  const tx = txWithStoredAdjustment();

  await expect(adjust(tx, 700)).resolves.toMatchObject({ replayed: true });
  expect(tx.billingAccount.updateMany).not.toHaveBeenCalled();
  expect(tx.ledgerTransaction.create).not.toHaveBeenCalled();
});

it.each([
  ["the opposite sign", -700],
  ["a different amount", 500],
])(
  "refuses the key reused with %s and moves nothing",
  async (_label, amountPaise) => {
    const tx = txWithStoredAdjustment();

    await expect(adjust(tx, amountPaise)).rejects.toBeInstanceOf(
      WalletAdjustmentKeyReusedError,
    );
    expect(tx.billingAccount.updateMany).not.toHaveBeenCalled();
    expect(tx.ledgerTransaction.create).not.toHaveBeenCalled();
  },
);
