/**
 * What a payment can still refund counts what the bank took on a dispute that
 * ended lost, charge-refunded or closed: the recorded deduction when there is
 * one, an explicit 0 as nothing, and the whole disputed amount while the
 * figure is not known.
 */
import { describe, expect, it } from "vitest";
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
      "closed with nothing deducted, recorded as 0",
      { status: "CLOSED", amountPaise: 800_000, deductedAmountPaise: 0 },
      800_000,
    ],
    [
      "closed with no figure recorded: the whole disputed amount counts",
      { status: "CLOSED", amountPaise: 800_000, deductedAmountPaise: null },
      0,
    ],
    [
      "won, whatever is recorded",
      { status: "WON", amountPaise: 800_000, deductedAmountPaise: null },
      800_000,
    ],
    [
      "a warning closed, whatever is recorded",
      { status: "WARNING_CLOSED", amountPaise: 800_000 },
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

  it("a closed dispute of 10,000 rupees with 4,000 taken: nothing is refundable until the figure is recorded, then 6,000", () => {
    const closed = { status: "CLOSED", amountPaise: 1_000_000 };

    expect(balance(1_000_000, { ...closed, deductedAmountPaise: null })).toBe(
      0,
    );
    expect(
      balance(1_000_000, { ...closed, deductedAmountPaise: 400_000 }),
    ).toBe(600_000);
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
      Prisma.sql`p."amountPaise"`,
    );
    const text = sql.strings.join("?").replace(/\s+/g, " ");
    expect(text).toContain(
      'COALESCE(d."deductedAmountPaise", d."amountPaise")',
    );
    // One rule for all three statuses: no branch reads a missing figure as 0.
    expect(text).not.toContain('COALESCE(d."deductedAmountPaise", 0)');
    expect(sql.values).toEqual(
      expect.arrayContaining(["LOST", "CHARGE_REFUNDED", "CLOSED"]),
    );
  });

  it("a status filter for money the bank took leaves out only a row recorded as nothing taken", () => {
    expect(RETURNED_DISPUTE_WHERE).toEqual({
      status: { in: ["LOST", "CHARGE_REFUNDED", "CLOSED"] },
      OR: [{ deductedAmountPaise: null }, { deductedAmountPaise: { gt: 0 } }],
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
    ["CHARGE_REFUNDED", 0, null],
    ["CLOSED", 250_000, 250_000],
    ["CLOSED", 900_000, 800_000],
    // Closed with nothing taken is recorded as 0; with no figure it is not known.
    ["CLOSED", 0, 0],
    ["CLOSED", null, null],
    // A verdict in the platform's favour took nothing, whatever was reported.
    ["WON", 250_000, 0],
    ["WON", null, 0],
    ["WARNING_CLOSED", null, 0],
    // A live status records nothing.
    ["NEEDS_RESPONSE", 250_000, null],
    ["UNDER_REVIEW", 0, null],
  ] as const)("%s reporting %s records %s", (verdict, reported, recorded) => {
    expect(recordedDeductionPaise(verdict, 800_000, reported)).toBe(recorded);
  });
});
