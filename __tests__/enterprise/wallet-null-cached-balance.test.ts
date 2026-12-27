/**
 * @vitest-environment node
 */

/**
 * `BillingAccount.walletBalancePaise` is nullable, and an INVOICE-funded
 * account is created without one. Postgres evaluates `NULL + amount` to `NULL`,
 * so `walletCredit`'s increment silently no-opped on exactly those accounts
 * while the ledger CREDIT posted: the cache and the journal disagreed forever,
 * and only the nightly reconciler noticed. The fake transaction below reproduces
 * that NULL arithmetic rather than JavaScript's, which is what makes the pin
 * meaningful — an `Int?` column that behaves like zero would have passed before
 * the fix too.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("../../lib/prisma", () => ({ __esModule: true, default: {} }));
import {
  WalletInsufficientFundsError,
  walletCredit,
  walletDebit,
} from "../../lib/api/organizations/wallet";

/** A billing account row whose cached balance obeys Postgres NULL arithmetic. */
function invoiceFundedAccount() {
  const row = {
    walletBalancePaise: null as number | null,
    currency: "INR",
    ownerOrgId: "org_1",
  };
  return {
    row,
    tx: {
      billingAccount: {
        updateMany: vi.fn(
          async (args: {
            where: { walletBalancePaise?: null | { gte: number } };
            data: { walletBalancePaise: number | { decrement: number } };
          }) => {
            const guard = args.where.walletBalancePaise;
            // `walletBalancePaise: null` in the WHERE matches only a row that still
            // has no cached balance, exactly like the SQL `IS NULL`.
            if (guard === null) {
              if (row.walletBalancePaise !== null) return { count: 0 };
              row.walletBalancePaise = args.data.walletBalancePaise as number;
              return { count: 1 };
            }
            // `gte` is the debit's sufficiency guard. SQL comparisons against
            // NULL are UNKNOWN rather than true, so it matches nothing on an
            // unseeded row — the reason the seed above cannot let a debit
            // through that the balance does not cover.
            if (
              row.walletBalancePaise === null ||
              row.walletBalancePaise < (guard as { gte: number }).gte
            )
              return { count: 0 };
            row.walletBalancePaise -= (
              args.data.walletBalancePaise as { decrement: number }
            ).decrement;
            return { count: 1 };
          },
        ),
        update: vi.fn(
          async (args: {
            data: { walletBalancePaise: { increment: number } };
          }) => {
            row.walletBalancePaise =
              row.walletBalancePaise === null
                ? null
                : row.walletBalancePaise +
                  args.data.walletBalancePaise.increment;
            return { ...row };
          },
        ),
      },
    },
  };
}

beforeEach(() => vi.clearAllMocks());

describe("walletCredit against a NULL cached balance (#1459)", () => {
  it("credits a NULL cached balance to a real number", async () => {
    const { row, tx } = invoiceFundedAccount();

    const result = await walletCredit(tx as never, {
      billingAccountId: "ba_1",
      amountPaise: 123400,
      reason: "TOPUP",
    });

    expect(row.walletBalancePaise).toBe(123400);
    expect(result.balanceAfter).toBe(123400);
  });
});

describe("walletDebit against a NULL cached balance (#1459)", () => {
  it("seeds the cache to zero and still refuses the debit", async () => {
    const { row, tx } = invoiceFundedAccount();

    await expect(
      walletDebit(tx as never, {
        billingAccountId: "ba_1",
        amountPaise: 5000,
        reason: "BOOKING",
      }),
    ).rejects.toThrow(WalletInsufficientFundsError);

    // The seed is the fix for the credit path; on the debit path it must not
    // become a licence to spend. Zero is a real balance, and the gte guard
    // refuses it exactly as it refuses any other insufficient one.
    expect(row.walletBalancePaise).toBe(0);
  });
});
