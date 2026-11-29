/**
 * What a payment can still refund counts what the bank actually took on a
 * dispute: the recorded deduction when there is one, the disputed amount when
 * a lost dispute carries none, and a dispute closed with a deduction too.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  REFUNDABLE_BALANCE_SELECT,
  RETURNED_DISPUTE_WHERE,
  refundableBalancePaise,
} from "@/lib/payments/refundable-balance";
import { refundableBalancePaiseSql } from "@/lib/payments/refundable-balance-sql";
import { recordedDeductionPaise } from "@/lib/payments/dispute-status";
import { Prisma } from "@prisma/client";

const balance = (
  gross: number,
  dispute: {
    amountPaise: number;
    status: string;
    deductedAmountPaise?: number | null;
  },
) => refundableBalancePaise(gross, { refunds: [], disputes: [dispute] });

describe("the refundable balance after a dispute", () => {
  it.each([
    [
      "closed with the whole payment deducted",
      { status: "CLOSED", amountPaise: 800_000, deductedAmountPaise: 800_000 },
      0,
    ],
    [
      "closed with nothing deducted",
      { status: "CLOSED", amountPaise: 800_000, deductedAmountPaise: null },
      800_000,
    ],
    [
      "lost for less than was disputed",
      { status: "LOST", amountPaise: 800_000, deductedAmountPaise: 300_000 },
      500_000,
    ],
    [
      "lost with no figure from the gateway",
      { status: "LOST", amountPaise: 300_000, deductedAmountPaise: null },
      500_000,
    ],
    [
      "charge refunded, a row written before the deduction was recorded",
      { status: "CHARGE_REFUNDED", amountPaise: 800_000 },
      0,
    ],
    [
      "still open",
      { status: "UNDER_REVIEW", amountPaise: 800_000, deductedAmountPaise: 1 },
      800_000,
    ],
  ])("%s", (_label, dispute, left) => {
    expect(balance(800_000, dispute)).toBe(left);
  });

  it("reads the deduction with the balance", () => {
    expect(REFUNDABLE_BALANCE_SELECT.disputes.select).toEqual({
      amountPaise: true,
      status: true,
      deductedAmountPaise: true,
    });
  });

  it("the query projection counts the same rows the same way", () => {
    const sql = refundableBalancePaiseSql(
      Prisma.sql`p.id`,
      Prisma.sql`p.amount`,
    );
    const text = sql.strings.join("?").replace(/\s+/g, " ");
    expect(text).toContain(
      'COALESCE(d."deductedAmountPaise", d."amountPaise")',
    );
    expect(text).toContain('COALESCE(d."deductedAmountPaise", 0)');
    expect(sql.values).toEqual(
      expect.arrayContaining(["LOST", "CHARGE_REFUNDED", "CLOSED"]),
    );
  });

  it("a status filter for money the bank took includes a close with a deduction", () => {
    expect(RETURNED_DISPUTE_WHERE).toEqual({
      OR: [
        { status: { in: ["LOST", "CHARGE_REFUNDED"] } },
        { status: "CLOSED", deductedAmountPaise: { gt: 0 } },
      ],
    });
  });
});

describe("what a verdict records as taken by the bank", () => {
  it.each([
    ["LOST", 300_000, 300_000],
    ["LOST", 900_000, 800_000],
    ["LOST", null, null],
    ["LOST", 0, null],
    ["CHARGE_REFUNDED", 800_000, 800_000],
    ["CLOSED", 250_000, 250_000],
    ["CLOSED", null, null],
    ["WON", 250_000, null],
    ["WARNING_CLOSED", 250_000, null],
  ] as const)("%s reporting %s records %s", (verdict, reported, recorded) => {
    expect(recordedDeductionPaise(verdict, 800_000, reported)).toBe(recorded);
  });

  it.each([
    "app/api/webhooks/utils.ts",
    "scripts/disputes/reconcile-disputes.ts",
    "lib/payments/operations/refund.ts",
    "scripts/earnings/sync-payment-earnings.ts",
  ])("%s goes through the shared rule", (file) => {
    const source = readFileSync(join(__dirname, "..", "..", file), "utf8");
    expect(source).toMatch(
      /recordedDeductionPaise\(|disputesReturnedPaise\(|RETURNED_DISPUTE_WHERE/,
    );
    expect(source).not.toMatch(
      /status: \{ in: \["LOST", "CHARGE_REFUNDED"\] \}/,
    );
  });
});
