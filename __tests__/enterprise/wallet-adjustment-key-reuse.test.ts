/**
 * @vitest-environment node
 */

// Invariant: an ops wallet adjustment key replayed with the same signed amount is a no-op, and one
// replayed with any other amount is refused as WALLET_ADJUSTMENT_KEY_REUSED, through the real ledger poster.

import { expect, it, vi } from "vitest";
vi.mock("@/lib/observability/report", () => ({
  reportSentryError: vi.fn(),
  reportSentryMessage: vi.fn(),
}));

import {
  adjustWallet,
  WalletAdjustmentKeyReusedError,
} from "@/lib/api/organizations/wallet";
import { reportSentryError } from "@/lib/observability/report";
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
      findUniqueOrThrow: vi
        .fn()
        .mockResolvedValue({ ownerOrgId: "org_1", walletBalancePaise: 700 }),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    ledgerAccount: { createMany: vi.fn() },
    ledgerTransaction: {
      findUnique: vi.fn().mockResolvedValue(storedCredit),
      create: vi.fn(),
    },
    ledgerEntry: {
      findFirst: vi
        .fn()
        .mockResolvedValue({ direction: "CREDIT", amountPaise: 700 }),
    },
  };
}

const adjust = (tx: unknown, amountPaise: number, idempotencyKey = "k1") =>
  adjustWallet(tx as Tx, {
    billingAccountId: "ba_1",
    amountPaise,
    idempotencyKey,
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

it("reports a reused key as an expected refusal, not a fault", async () => {
  vi.mocked(reportSentryError, { deep: true }).mockClear();

  // The poster reports each key once per process, so this case has its own.
  await expect(
    adjust(txWithStoredAdjustment(), 500, "k-reported"),
  ).rejects.toBeInstanceOf(WalletAdjustmentKeyReusedError);

  expect(reportSentryError).toHaveBeenCalledTimes(1);
  expect(reportSentryError).toHaveBeenCalledWith(
    expect.any(Error),
    expect.objectContaining({
      op: "ledger.replay-conflict",
      expected: true,
      level: "info",
    }),
  );
});
