/**
 * @vitest-environment node
 */

/**
 * Pins recordTdsReversal: a paid earning gives back its payout's rate on the
 * gross each reversed slice carried, so its slices sum to the whole; the cap
 * against a double reversal; and the filed-aware (FY, quarter) policy. Unit
 * test over a stubbed tx, the helper's only prisma surface.
 */

import { describe, expect, it, vi } from "vitest";
import {
  recordTdsReversal,
  getIndianFinancialYear,
  getIndianFYQuarter,
} from "@/lib/payments/tax/tds-service";

type Row = Record<string, unknown>;

function makeTx(
  original: Row | null,
  priorReversals: Row[] = [],
  earning: Row | null = null,
) {
  const created: Row[] = [];
  const adjustments: Row[] = [];
  const tx = {
    tDSRecord: {
      findFirst: vi.fn(async () => original),
      findMany: vi.fn(async () => priorReversals),
      create: vi.fn(async ({ data }: { data: Row }) => {
        created.push(data);
        return { id: "tdsr_new", ...data };
      }),
    },
    expertEarnings: { findUnique: vi.fn(async () => earning) },
    // #778 §D — every reversal also emits the TdsAdjustment filing artifact.
    tdsAdjustment: {
      create: vi.fn(async ({ data }: { data: Row }) => {
        adjustments.push(data);
        return { id: "tdsadj_new", ...data };
      }),
    },
  };
  return { tx: tx as never, created, adjustments };
}

const ORIGINAL = {
  id: "tdsr_1",
  payoutId: "po_1",
  expertProfileId: "cp_1",
  financialYear: "2025-26",
  quarter: 2,
  cumulativeAmountCreditedPaise: 100_000,
  tdsAmountPaise: 1_000,
  tdsRateBps: 1000,
  tdsSection: "194J",
  isReversal: false,
  isReportedInForm26Q: false,
};

/** A fee-free ₹100 earning at the original's 10 %: its whole slice carries ₹10 of tax. */
const EARNING = {
  grossAmountPaise: 10_000,
  expertSharePaise: 10_000,
  refundedSharePaise: 10_000,
};

const PARAMS = {
  payoutId: "po_1",
  expertProfileId: "cp_1",
  earning: { id: "earn_1", reversedSharePaise: 10_000 },
};

/** The earning after `reversedSharePaise` more of it was reversed, `refundedBefore` already. */
const reversedSlice = (refundedBefore: number, reversedSharePaise: number) => ({
  stub: makeTx({ ...ORIGINAL }, [], {
    ...EARNING,
    refundedSharePaise: refundedBefore + reversedSharePaise,
  }),
  params: { ...PARAMS, earning: { id: "earn_1", reversedSharePaise } },
});

describe("recordTdsReversal", () => {
  it("full refund reverses the full withholding, copying FY+quarter from an unfiled original", async () => {
    const { tx, created } = makeTx({ ...ORIGINAL }, [], EARNING);
    const result = await recordTdsReversal(tx, PARAMS);

    expect(result).not.toBeNull();
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({
      tdsAmountPaise: -1_000,
      isReversal: true,
      // unfiled original → corrected in place: original's FY/quarter pair
      financialYear: "2025-26",
      quarter: 2,
      tdsSection: "194J",
      payoutId: "po_1",
      earningsId: "earn_1",
    });
  });

  it("stamps the CURRENT IST FY+quarter when the original is already filed in 26Q", async () => {
    const { tx, created } = makeTx(
      { ...ORIGINAL, isReportedInForm26Q: true },
      [],
      EARNING,
    );
    await recordTdsReversal(tx, PARAMS);

    expect(created).toHaveLength(1);
    // filed original → adjust-against-future-liability: both fields from now
    expect(created[0].financialYear).toBe(getIndianFinancialYear());
    expect(created[0].quarter).toBe(getIndianFYQuarter());
  });

  it("caps a second cascade at zero — no double reversal after a full reversal exists", async () => {
    const { tx, created } = makeTx(
      { ...ORIGINAL },
      [{ tdsAmountPaise: -1_000 }],
      EARNING,
    );
    const result = await recordTdsReversal(tx, PARAMS);

    expect(result).toBeNull();
    expect(created).toHaveLength(0);
  });

  it("caps accumulated partial reversals at the original withholding", async () => {
    // 600 already reversed; a 70 % slice carries 700 but only 400 remains.
    const { tx, created } = makeTx(
      { ...ORIGINAL },
      [{ tdsAmountPaise: -600 }],
      {
        ...EARNING,
        refundedSharePaise: 7_000,
      },
    );
    await recordTdsReversal(tx, {
      ...PARAMS,
      earning: { id: "earn_1", reversedSharePaise: 7_000 },
    });

    expect(created).toHaveLength(1);
    expect(created[0].tdsAmountPaise).toBe(-400);
  });

  it("gives back the tax on the slice reversed after the payout, whatever was refunded before it", async () => {
    // ₹50 refunded before the payout; the other ₹50 after it carries the ₹5 withheld on it.
    const { stub, params } = reversedSlice(5_000, 5_000);
    await recordTdsReversal(stub.tx, params);

    expect(stub.created[0].tdsAmountPaise).toBe(-500);
  });

  it("slices of one earning give back its whole withholding, to the paisa", async () => {
    const slices = [3_333, 3_333, 3_334];
    let refunded = 0;
    let back = 0;
    for (const slice of slices) {
      const { stub, params } = reversedSlice(refunded, slice);
      await recordTdsReversal(stub.tx, params);
      back -= (stub.created[0]?.tdsAmountPaise as number | undefined) ?? 0;
      refunded += slice;
    }

    expect(back).toBe(1_000);
  });

  it("reverses only the refunded booking's own 0.1 %, leaving a year-to-date catch-up withheld", async () => {
    // Crossing payout withheld ₹510 on ₹5,10,000; its ₹20,000 booking is fully refunded.
    const { tx, created } = makeTx(
      {
        ...ORIGINAL,
        tdsAmountPaise: 51_000,
        tdsRateBps: 10,
        tdsSection: "194O",
      },
      [],
      {
        grossAmountPaise: 2_000_000,
        expertSharePaise: 1_600_000,
        refundedSharePaise: 1_600_000,
      },
    );
    await recordTdsReversal(tx, {
      ...PARAMS,
      earning: { id: "earn_1", reversedSharePaise: 1_600_000 },
    });

    expect(created[0].tdsAmountPaise).toBe(-2_000);
  });

  it("a payout that came back whole gives back its whole withholding", async () => {
    const { tx, created } = makeTx({ ...ORIGINAL });
    await recordTdsReversal(tx, { payoutId: "po_1", expertProfileId: "cp_1" });

    expect(created[0]).toMatchObject({ tdsAmountPaise: -1_000 });
  });

  it("no-ops when there is no original withholding", async () => {
    const { tx, created } = makeTx(null);
    const result = await recordTdsReversal(tx, PARAMS);

    expect(result).toBeNull();
    expect(created).toHaveLength(0);
  });
});

describe("two reversals on one payout in one quarter", () => {
  it("both commit, and the one reversal row the unique key allows sums them", async () => {
    // A stateful tx that enforces (consultant, FY, quarter, payout, isReversal).
    const rows: Row[] = [{ ...ORIGINAL, challanNumber: null }];
    const earning = { ...EARNING, refundedSharePaise: 0 };
    const adjustments: Row[] = [];
    const key = (r: Row) =>
      [
        r.expertProfileId,
        r.financialYear,
        r.quarter,
        r.payoutId,
        r.isReversal,
      ].join("|");
    const tx = {
      tDSRecord: {
        findFirst: vi.fn(async () => rows.find((r) => !r.isReversal) ?? null),
        findMany: vi.fn(async () => rows.filter((r) => r.isReversal)),
        create: vi.fn(async ({ data }: { data: Row }) => {
          if (rows.some((r) => key(r) === key(data))) {
            throw Object.assign(new Error("Unique constraint failed"), {
              code: "P2002",
            });
          }
          const row = {
            id: `tdsr_${rows.length + 1}`,
            isReportedInForm26Q: false,
            challanNumber: null,
            ...data,
          };
          rows.push(row);
          return row;
        }),
        updateMany: vi.fn(
          async ({
            where,
            data,
          }: {
            where: Row;
            data: { tdsAmountPaise: { decrement: number } };
          }) => {
            const row = rows.find(
              (r) =>
                r.id === where.id &&
                r.tdsAmountPaise === where.tdsAmountPaise &&
                r.isReportedInForm26Q === false,
            );
            if (!row) return { count: 0 };
            row.tdsAmountPaise =
              (row.tdsAmountPaise as number) - data.tdsAmountPaise.decrement;
            return { count: 1 };
          },
        ),
      },
      expertEarnings: {
        findUnique: vi.fn(async function () {
          return { ...earning };
        }),
      },
      tdsAdjustment: {
        create: vi.fn(async ({ data }: { data: Row }) => {
          adjustments.push(data);
          return data;
        }),
      },
    } as never;

    // Two refunds of the one earning: 30 % then 20 % of it, each applied to the row first.
    earning.refundedSharePaise = 3_000;
    await recordTdsReversal(tx, {
      ...PARAMS,
      earning: { id: "earn_1", reversedSharePaise: 3_000 },
      refundId: "rf_1",
    });
    earning.refundedSharePaise = 5_000;
    await recordTdsReversal(tx, {
      ...PARAMS,
      earning: { id: "earn_1", reversedSharePaise: 2_000 },
      refundId: "rf_2",
    });

    const reversals = rows.filter((r) => r.isReversal);
    expect(reversals).toHaveLength(1);
    expect(reversals[0].tdsAmountPaise).toBe(-500);
    expect(
      adjustments.map((a) => [a.refundId, a.amountPaise, a.tdsRecordId]),
    ).toEqual([
      ["rf_1", -300, reversals[0].id],
      ["rf_2", -200, reversals[0].id],
    ]);
  });
});
