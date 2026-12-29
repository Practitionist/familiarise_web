/**
 * @vitest-environment node
 */

/**
 * A confirmed top-up first settles the org's open shortfall receivable and
 * credits the wallet only with the rest, in one balanced journal, so the cached
 * balance equals balance(WALLET). Invoice accruals stay with their invoices.
 * Runs the real confirmTopUp and postLedgerTxn over an in-memory ledger.
 */

import { describe, expect, it, vi } from "vitest";
import { confirmTopUp } from "@/lib/api/organizations/wallet";
import { postLedgerTxn } from "@/lib/payments/ledger/post";
import type { Db } from "@/lib/prisma";
import { txDouble } from "../fixtures/tx-double";
import { memLedgerJournals } from "../fixtures/mem-ledger-journals";

vi.mock("../../lib/prisma", () => ({ __esModule: true, default: {} }));
vi.mock("../../lib/observability/report", () => ({
  reportSentryError: vi.fn(),
  reportSentryMessage: vi.fn(),
}));
// A late capture nobody has refunded at the gateway.
const mockReturnLateCapture = vi.hoisted(() =>
  vi.fn(async function (..._a: unknown[]) {
    return {
      returned: false,
      refunds: [],
    };
  }),
);
vi.mock("../../lib/payments/operations/wallet-refund", () => ({
  returnLateCapture: (...a: unknown[]) => mockReturnLateCapture(...a),
}));

const ORG = "org-iitm";
const RECEIVABLE = `ORG_RECEIVABLE|${ORG}|_|INR`;
const WALLET = `WALLET|${ORG}|_|INR`;

type Entry = {
  accountId: string;
  direction: "DEBIT" | "CREDIT";
  amountPaise: bigint;
};
type Txn = { idempotencyKey: string; entries: { create: Entry[] } };
type EntryWhere = {
  account: { kind: string; organizationId: string };
  transaction: { OR: { idempotencyKey: { startsWith: string } }[] };
};

async function makeWorld(topUpPaise: number) {
  const txns: Txn[] = [];
  const account = { walletBalancePaise: 0 as number | null, ownerOrgId: ORG };
  const tx = {
    ...memLedgerJournals(txns),
    ledgerEntry: {
      findMany: vi.fn(async ({ where }: { where: EntryWhere }) =>
        txns
          .filter((t) =>
            where.transaction.OR.some((o) =>
              t.idempotencyKey.startsWith(o.idempotencyKey.startsWith),
            ),
          )
          .flatMap((t) =>
            t.entries.create.map((e) => ({
              ...e,
              transaction: { idempotencyKey: t.idempotencyKey },
            })),
          )
          .filter((e) => e.accountId === RECEIVABLE),
      ),
    },
    walletTopUp: {
      updateMany: vi.fn(async function () {
        return { count: 1 };
      }),
      update: vi.fn(async function () {
        return {};
      }),
      findUnique: vi.fn(async function () {
        return { billingAccountId: "ba-iitm" };
      }),
      findUniqueOrThrow: vi.fn(async function () {
        return {
          id: "topup-1",
          billingAccountId: "ba-iitm",
          amountPaise: topUpPaise,
          notes: null,
        };
      }),
    },
    billingAccount: {
      updateMany: vi.fn(async function () {
        return { count: 0 };
      }),
      update: vi.fn(
        async ({
          data,
        }: {
          data: { walletBalancePaise: { increment: number } };
        }) => {
          account.walletBalancePaise =
            (account.walletBalancePaise ?? 0) +
            data.walletBalancePaise.increment;
          return { ...account, currency: "INR" };
        },
      ),
      findUniqueOrThrow: vi.fn(async () => account),
    },
    systemEvent: { findFirst: vi.fn(async () => null) },
    organization: {
      findUnique: vi.fn(async function () {
        return { status: "ACTIVE", deletedAt: null };
      }),
    },
  };
  // An abandoned member overage the wallet could not restore, and an invoice accrual.
  const receivable = (
    key: string,
    paise: number,
    credit: "DISCOUNT" | "PLATFORM_FEE",
  ) =>
    postLedgerTxn(txDouble(tx), {
      idempotencyKey: key,
      kind: "OVERAGE_MEMBER",
      postings: [
        {
          account: { kind: "ORG_RECEIVABLE", organizationId: ORG },
          direction: "DEBIT",
          amountPaise: paise,
        },
        {
          account: { kind: credit },
          direction: "CREDIT",
          amountPaise: paise,
        },
      ],
    });
  await receivable("overage-restore:ev-1", 25_000, "DISCOUNT");
  await receivable("booking:pay-invoiced", 40_000, "PLATFORM_FEE");

  const db = {
    ...tx,
    walletTopUp: {
      updateMany: vi.fn(async function () {
        return { count: 1 };
      }),
      findUnique: vi.fn(async function () {
        return {
          id: "topup-1",
          status: "FAILED",
          billingAccountId: "ba-iitm",
          amountPaise: topUpPaise,
          billingAccount: account,
        };
      }),
    },
    $transaction: (fn: (t: unknown) => Promise<unknown>) => fn(tx),
  } as unknown as Db;
  const confirm = (amountPaise = topUpPaise) =>
    confirmTopUp(db, {
      clientIdempotencyKey: "we_1",
      gatewayPaymentId: "pay_1",
      amountPaise,
    });
  const net = (accountId: string) =>
    txns
      .flatMap((t) => t.entries.create)
      .filter((e) => e.accountId === accountId)
      .reduce(
        (s, e) =>
          s + (e.direction === "CREDIT" ? 1 : -1) * Number(e.amountPaise),
        0,
      );
  return { account, confirm, net, tx };
}

describe("a top-up settles the org's open receivable first", () => {
  it("₹1,000 against ₹250 owed credits the wallet ₹750", async () => {
    const world = await makeWorld(100_000);

    const result = await world.confirm();

    expect(result).toEqual({
      confirmed: true,
      balanceAfter: 75_000,
      receivableSettledPaise: 25_000,
    });
    expect(world.account.walletBalancePaise).toBe(75_000);
    expect(world.net(WALLET)).toBe(75_000);
    expect(world.net(RECEIVABLE)).toBe(-40_000);
  });

  it("a late capture on an abandoned (FAILED) top-up is credited like a pending one", async () => {
    const world = await makeWorld(100_000);
    world.tx.walletTopUp.updateMany
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValueOnce({ count: 1 });

    const result = await world.confirm();

    expect(world.tx.walletTopUp.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: { clientIdempotencyKey: "we_1", status: "FAILED" },
      }),
    );
    expect(result).toEqual({
      confirmed: true,
      balanceAfter: 75_000,
      receivableSettledPaise: 25_000,
    });
    expect(world.net(WALLET)).toBe(75_000);
  });

  it("a top-up smaller than the receivable leaves the wallet at zero", async () => {
    const world = await makeWorld(20_000);

    const result = await world.confirm();

    expect(result.receivableSettledPaise).toBe(20_000);
    expect(world.account.walletBalancePaise).toBe(0);
    expect(world.net(WALLET)).toBe(0);
    expect(world.net(RECEIVABLE)).toBe(-45_000);
  });
});

it("a late capture that names another amount is neither credited nor refunded", async () => {
  const world = await makeWorld(100_000);
  world.tx.walletTopUp.updateMany.mockResolvedValueOnce({ count: 0 });

  await expect(world.confirm(80_000)).rejects.toThrow(/amount mismatch/);
  expect(mockReturnLateCapture).not.toHaveBeenCalled();
  expect(world.net(WALLET)).toBe(0);
});
