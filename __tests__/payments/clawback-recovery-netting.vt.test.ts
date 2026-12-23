/**
 * @vitest-environment node
 *
 * A clawback owed by a consultant is netted from their next payout, never
 * below the payout floor, and whatever the payout cannot absorb carries to
 * the one after — all read from and posted to the ledger.
 */
import { expect, it, vi } from "vitest";
vi.mock("@/lib/payments/payouts/clawback-notifications", () => ({
  stageClawbackNotice: vi.fn(),
  stageRaisedClawback: vi.fn(),
}));
vi.mock("../../lib/prisma", () => ({ __esModule: true, default: {} }));

import { txDouble } from "../fixtures/tx-double.vt";
import {
  clawbackRecoveredPaise,
  outstandingClawbackPaise,
  recoverClawbackOnPayout,
  recoverablePaise,
} from "@/lib/payments/payouts/clawback-recovery";

type Entry = {
  accountId: string;
  direction: "DEBIT" | "CREDIT";
  amountPaise: bigint;
};
type Txn = {
  idempotencyKey: string;
  payoutId: string | null;
  entries: Entry[];
};

/** Just enough of the journal for postLedgerTxn and the recovery reads. */
function fakeLedger(seed: Txn[]) {
  const txns = [...seed];
  const pick = (t: Txn, direction?: string) => ({
    idempotencyKey: t.idempotencyKey,
    payoutId: t.payoutId,
    entries: t.entries.filter((e) => !direction || e.direction === direction),
  });
  return txDouble({
    ledgerAccount: { createMany: vi.fn().mockResolvedValue({ count: 0 }) },
    ledgerTransaction: {
      findUnique: vi.fn(
        async ({ where }: { where: { idempotencyKey: string } }) =>
          txns.find((t) => t.idempotencyKey === where.idempotencyKey) ?? null,
      ),
      findMany: vi.fn(
        async (args: {
          where: {
            idempotencyKey: { in?: string[]; startsWith?: string };
            entries?: { some: { accountId: string } };
          };
          select: { entries?: { where?: { direction: string } } };
        }) =>
          txns
            .filter((t) => {
              const k = args.where.idempotencyKey;
              if (k.in && !k.in.includes(t.idempotencyKey)) return false;
              if (k.startsWith && !t.idempotencyKey.startsWith(k.startsWith))
                return false;
              const some = args.where.entries?.some;
              return (
                !some || t.entries.some((e) => e.accountId === some.accountId)
              );
            })
            .map((t) => pick(t, args.select.entries?.where?.direction)),
      ),
      create: vi.fn(
        async ({
          data,
        }: {
          data: {
            idempotencyKey: string;
            payoutId: string | null;
            entries: { create: Entry[] };
          };
        }) => {
          txns.push({
            idempotencyKey: data.idempotencyKey,
            payoutId: data.payoutId,
            entries: data.entries.create,
          });
          return { id: data.idempotencyKey };
        },
      ),
    },
    ledgerEntry: {
      groupBy: vi.fn(async ({ where }: { where: { accountId: string } }) => {
        const sums = { DEBIT: BigInt(0), CREDIT: BigInt(0) };
        for (const t of txns)
          for (const e of t.entries)
            if (e.accountId === where.accountId)
              sums[e.direction] += e.amountPaise;
        return (["DEBIT", "CREDIT"] as const).map((direction) => ({
          direction,
          _sum: { amountPaise: sums[direction] },
        }));
      }),
    },
    expertPayout: { findMany: vi.fn().mockResolvedValue([]) },
  });
}

const CP = "cp_1";
const RECEIVABLE = `EXPERT_RECEIVABLE|_|${CP}|INR`;
const PAYABLE = `EXPERT_PAYABLE|_|${CP}|INR`;
const payee = { rail: "CONSULTANT" as const, expertProfileId: CP };

it("nets the clawback from the next payout and carries the remainder", async () => {
  // A ₹1,500 refund landed after an earlier payout was paid.
  const db = fakeLedger([
    {
      idempotencyKey: "clawback:rf_1:po_0",
      payoutId: "po_0",
      entries: [
        {
          accountId: RECEIVABLE,
          direction: "DEBIT",
          amountPaise: BigInt(150_000),
        },
        {
          accountId: PAYABLE,
          direction: "CREDIT",
          amountPaise: BigInt(150_000),
        },
      ],
    },
  ]);

  // ₹2,000 releasable keeps the ₹500 floor and ₹500 of withholding room: ₹1,000 can go.
  const first = await recoverClawbackOnPayout(db, {
    payee,
    payoutId: "po_1",
    recoverablePaise: recoverablePaise(200_000, 50_000, 50_000),
  });
  expect(first).toBe(100_000);
  expect(await clawbackRecoveredPaise(db, "po_1")).toBe(100_000);
  expect(await outstandingClawbackPaise(db, payee)).toBe(50_000);

  // The ₹500 remainder comes out of the following payout.
  const second = await recoverClawbackOnPayout(db, {
    payee,
    payoutId: "po_2",
    recoverablePaise: recoverablePaise(200_000, 50_000, 50_000),
  });
  expect(second).toBe(50_000);
  expect(await outstandingClawbackPaise(db, payee)).toBe(0);
});

it("the ceiling keeps the payout minimum and the withholding room, never below zero", () => {
  // ₹6,000 with ₹6 of room keeps ₹256: ₹5,744 can go to the debt.
  expect(recoverablePaise(600_000, 25_000, 600)).toBe(574_400);
  expect(recoverablePaise(20_000, 25_000, 600)).toBe(0);
  expect(recoverablePaise(100_000, 25_000, -5)).toBe(75_000);
});
