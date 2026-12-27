/**
 * @vitest-environment node
 */

// Invariant: one ledger transaction ensures its distinct accounts with one ordered insert on the caller's client.

import { expect, it, vi } from "vitest";
vi.mock("@/lib/observability/report", () => ({
  reportSentryError: vi.fn(),
  reportSentryMessage: vi.fn(),
}));

import { ledgerAccountId, postLedgerTxn } from "@/lib/payments/ledger/post";
import type { PrismaLike } from "@/lib/prisma";

it("dedupes repeated accounts into one createMany and keeps each entry on its account", async () => {
  const createMany = vi.fn(async function () {
    return { count: 2 };
  });
  const create = vi.fn(async function () {
    return { id: "ltxn_1" };
  });
  const db = {
    ledgerAccount: { createMany },
    ledgerTransaction: { findUnique: vi.fn(async () => null), create },
  } as unknown as PrismaLike;
  const wallet = { kind: "WALLET" as const, organizationId: "org_1" };
  const cash = { kind: "CASH" as const };

  await postLedgerTxn(db, {
    idempotencyKey: "k1",
    kind: "BOOKING",
    postings: [
      { account: wallet, direction: "DEBIT", amountPaise: 100 },
      { account: cash, direction: "CREDIT", amountPaise: 60 },
      { account: cash, direction: "CREDIT", amountPaise: 40 },
    ],
  });

  expect(createMany).toHaveBeenCalledTimes(1);
  expect(createMany).toHaveBeenCalledWith({
    data: [ledgerAccountId(cash), ledgerAccountId(wallet)].map((id) =>
      expect.objectContaining({ id }),
    ),
    skipDuplicates: true,
  });
  const entries = (
    create.mock.calls[0] as unknown as [
      { data: { entries: { create: { accountId: string }[] } } },
    ]
  )[0].data.entries.create;
  expect(entries.map((e) => e.accountId)).toEqual([
    ledgerAccountId(wallet),
    ledgerAccountId(cash),
    ledgerAccountId(cash),
  ]);
});
