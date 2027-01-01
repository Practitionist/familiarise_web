/**
 * @vitest-environment node
 */

/**
 * #1230 — TDS return draft builder invariants: FY/quarter labelling on IST
 * edges, reversal netting, per-deductee section classification, and the
 * Form 26Q→140 label switch at FY 2026-27.
 */

import { describe, expect, it, vi } from "vitest";
import {
  buildTdsReturnCsv,
  buildTdsReturnDraft,
  closedIndianFyQuarterOf,
  indianFyQuarterOf,
  tdsDeducteeKey,
  type TdsReturnSourceRow,
} from "@/lib/compliance/tds-return";
import {
  accumulateByDeductee,
  quarterCredits,
  runningTotalsBefore,
} from "@/lib/compliance/tds-credit";
import {
  buildSourceRows,
  loadPaymentCodesBySection,
} from "../../jobs/compliance/tds-26q-draft-export";

// The seeded TdsRate rows: 194O ends at the IT Act 2025 cutover with no code.
const mockSeededRates = vi.hoisted(() => [
  {
    section: "194O",
    paymentCode: null,
    effectiveFrom: new Date("2024-10-01T00:00:00+05:30"),
  },
  {
    section: "393-8(v)",
    paymentCode: "1035",
    effectiveFrom: new Date("2026-04-01T00:00:00+05:30"),
  },
]);
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    tdsRate: {
      findMany: async ({
        where,
      }: {
        where: { section: { in: string[] }; effectiveFrom: { lt: Date } };
      }) =>
        mockSeededRates
          .filter(
            (r) =>
              where.section.in.includes(r.section) &&
              r.effectiveFrom < where.effectiveFrom.lt,
          )
          .sort(
            (a, b) => b.effectiveFrom.getTime() - a.effectiveFrom.getTime(),
          ),
    },
  },
}));

describe("indianFyQuarterOf", () => {
  it("maps calendar months to IST fiscal quarters with the Apr-start FY label", () => {
    expect(indianFyQuarterOf(new Date("2026-04-15T00:00:00Z"))).toEqual({
      financialYear: "2026-27",
      quarter: 1,
    });
    // Mid-September IST (not 20:00Z, which is already Oct 1 IST).
    expect(indianFyQuarterOf(new Date("2026-09-30T10:00:00Z"))).toEqual({
      financialYear: "2026-27",
      quarter: 2,
    });
    expect(indianFyQuarterOf(new Date("2026-12-31T10:00:00Z"))).toEqual({
      financialYear: "2026-27",
      quarter: 3,
    });
    expect(indianFyQuarterOf(new Date("2027-01-01T00:00:00Z"))).toEqual({
      financialYear: "2026-27",
      quarter: 4,
    });
  });

  it("a March instant belongs to the PREVIOUS FY label (IST-aware)", () => {
    // 19:00Z = Apr 1 00:30 IST → NEW fiscal year already.
    expect(
      indianFyQuarterOf(new Date("2026-03-31T19:00:00Z")).financialYear,
    ).toBe("2026-27");
    // 18:29:59Z is still Mar 31 23:59 IST → prior-FY Q4; 18:30Z tips over.
    expect(indianFyQuarterOf(new Date("2026-03-31T18:29:59Z")).quarter).toBe(4);
    expect(indianFyQuarterOf(new Date("2026-03-31T18:30:01Z")).quarter).toBe(1);
    // 17:00Z = 22:30 IST on Mar 31 → previous FY.
    expect(
      indianFyQuarterOf(new Date("2026-03-31T17:00:00Z")).financialYear,
    ).toBe("2025-26");
  });
});

describe("closedIndianFyQuarterOf", () => {
  it("targets the quarter that ended, not the one containing the run (#1354)", () => {
    // The workflow fires 01:20 UTC on the 5th of Jan/Apr/Jul/Oct.
    expect(closedIndianFyQuarterOf(new Date("2027-04-05T01:20:00Z"))).toEqual({
      financialYear: "2026-27",
      quarter: 4,
    });
    expect(closedIndianFyQuarterOf(new Date("2027-01-05T01:20:00Z"))).toEqual({
      financialYear: "2026-27",
      quarter: 3,
    });
    expect(closedIndianFyQuarterOf(new Date("2026-07-05T01:20:00Z"))).toEqual({
      financialYear: "2026-27",
      quarter: 1,
    });
    expect(closedIndianFyQuarterOf(new Date("2026-10-05T01:20:00Z"))).toEqual({
      financialYear: "2026-27",
      quarter: 2,
    });
    // Mid-quarter re-run: still the last CLOSED quarter, never the open one.
    expect(closedIndianFyQuarterOf(new Date("2026-05-20T09:00:00Z"))).toEqual({
      financialYear: "2025-26",
      quarter: 4,
    });
  });
});

describe("buildTdsReturnDraft", () => {
  const base: TdsReturnSourceRow[] = [
    {
      deducteeType: "EXPERT",
      deducteeId: "c1",
      deducteeName: "Expert One",
      deducteePanLast4: "1234",
      deducteeGstin: null,
      tdsSection: "194O",
      paymentCode: "1005",
      amountCreditedPaise: 1_000_000,
      tdsDeductedPaise: 1_000,
      isReversal: false,
    },
    {
      deducteeType: "EXPERT",
      deducteeId: "c1",
      deducteeName: "Expert One",
      deducteePanLast4: "1234",
      deducteeGstin: null,
      tdsSection: "194O",
      paymentCode: "1005",
      amountCreditedPaise: 500_000,
      tdsDeductedPaise: -500,
      isReversal: true,
    },
    {
      deducteeType: "EXPERT",
      deducteeId: "c2",
      deducteeName: "Expert Two",
      deducteePanLast4: "5678",
      deducteeGstin: null,
      tdsSection: null,
      paymentCode: null,
      amountCreditedPaise: 250_000,
      tdsDeductedPaise: 2_500,
      isReversal: false,
    },
  ];

  it("nets reversals into the deduction totals and classifies by section", () => {
    const d = buildTdsReturnDraft(base, "2026-27", 1);
    expect(d.totalAmountCreditedPaise).toBe(1_750_000);
    // 1000 - 500 + 2500
    expect(d.totalTdsDeductedNetPaise).toBe(3_000);
    const c1 = d.deductees.find((x) => x.deducteeId === "c1");
    expect(c1?.tdsDeductedNetPaise).toBe(500);
    // Unstamped rows land under UNKNOWN with a warning, never silently dropped.
    expect(d.deductees.find((x) => x.tdsSection === "UNKNOWN")).toBeDefined();
    expect(d.warnings.join(" ")).toMatch(/tdsSection/);
  });

  it("switches the form label at FY 2026-27 (IT Act 2025 renumbering)", () => {
    expect(buildTdsReturnDraft(base, "2025-26", 4).formLabel).toBe("FORM_26Q");
    expect(buildTdsReturnDraft(base, "2026-27", 1).formLabel).toBe("FORM_140");
  });

  it("flags an empty quarter instead of filing silent zeros", () => {
    const d = buildTdsReturnDraft([], "2026-27", 3);
    expect(d.warnings.join(" ")).toMatch(/payout pipeline/i);
  });

  it("emits an organization deductee row alongside an expert row (#1354)", () => {
    const d = buildTdsReturnDraft(
      [
        ...base,
        {
          deducteeType: "ORGANIZATION",
          deducteeId: "org1",
          deducteeName: "Acme Advisory Pvt Ltd",
          deducteePanLast4: "9012",
          deducteeGstin: "27AAAAA0000A1Z5",
          tdsSection: "194J",
          paymentCode: "1004",
          amountCreditedPaise: 4_000_000,
          tdsDeductedPaise: 400_000,
          isReversal: false,
        },
      ],
      "2026-27",
      2,
    );

    const expert = d.deductees.find((x) => x.deducteeId === "c1");
    const org = d.deductees.find((x) => x.deducteeId === "org1");
    expect(expert?.deducteeType).toBe("EXPERT");
    expect(org?.deducteeType).toBe("ORGANIZATION");
    expect(org?.tdsSection).toBe("194J");
    expect(org?.tdsDeductedNetPaise).toBe(400_000);
    // 1_750_000 expert credits + the org's 4_000_000.
    expect(d.totalAmountCreditedPaise).toBe(5_750_000);
    // 1000 - 500 + 2500 + 400_000.
    expect(d.totalTdsDeductedNetPaise).toBe(403_000);
    // The org rail files a real return line now, so the standing "no return
    // artifact" warning must be gone rather than merely inaccurate.
    expect(d.warnings.join(" ")).not.toMatch(/OrganizationPayout/);
  });

  it("derives amountCreditedPaise directly from COMPLETED payouts net of reversal base reductions instead of cumulative watermark (#1481)", () => {
    // Q1 ended with watermark 6_000_000.
    // In Q2:
    //   1. Payout po_1 (1_000_000p) -> cumulative 7_000_000p
    //   2. Reversal (-500p at 10 bps = 500_000p base) -> lowers running total to 6_500_000p
    //   3. Payout po_2 (400_000p) -> cumulative 6_900_000p (still below 7_000_000p watermark!)
    // Under the old watermark-minus-baseline formula, windowMax (7_000_000) - baseline (6_000_000)
    // - reversal (500_000) = 500_000p (dropping po_2's 400_000p!).
    // Direct COMPLETED payout sum gives 1_000_000 + 400_000 - 500_000 = 900_000p.
    const byDeductee = accumulateByDeductee([
      {
        expertProfileId: "c1",
        organizationId: null,
        tdsSection: "194O",
        tdsRateBps: 10,
        cumulativeAmountCreditedPaise: 7_000_000,
        tdsAmountPaise: 1_000,
        isReversal: false,
        isReportedInForm26Q: false,
        payout: {
          id: "po_1",
          amountPaise: 1_000_000,
          tdsCreditPaise: 0,
          status: "COMPLETED",
        },
        orgPayout: null,
      },
      {
        expertProfileId: "c1",
        organizationId: null,
        tdsSection: "194O",
        tdsRateBps: 10,
        cumulativeAmountCreditedPaise: 6_500_000,
        tdsAmountPaise: -500,
        isReversal: true,
        isReportedInForm26Q: false,
        payout: {
          id: "po_1",
          amountPaise: 1_000_000,
          tdsCreditPaise: 0,
          status: "COMPLETED",
        },
        orgPayout: null,
      },
      {
        expertProfileId: "c1",
        organizationId: null,
        tdsSection: "194O",
        tdsRateBps: 10,
        cumulativeAmountCreditedPaise: 6_900_000,
        tdsAmountPaise: 400,
        isReversal: false,
        isReportedInForm26Q: false,
        payout: {
          id: "po_2",
          amountPaise: 400_000,
          tdsCreditPaise: 0,
          status: "COMPLETED",
        },
        orgPayout: null,
      },
    ]);

    const rows = buildSourceRows(
      byDeductee,
      new Map([[tdsDeducteeKey("EXPERT", "c1"), 6_000_000]]),
      new Map(),
      new Map([["194O", "1005"]]),
    );

    const primaryRow = rows.find((r) => !r.isReversal);
    expect(primaryRow?.amountCreditedPaise).toBe(900_000);
    expect(primaryRow?.tdsDeductedPaise).toBe(1_400);
  });

  it("retains unlinked positive base alongside linked COMPLETED payouts and ignores non-COMPLETED payout reversals", () => {
    const byDeductee = accumulateByDeductee([
      {
        expertProfileId: "c1",
        organizationId: null,
        tdsSection: "194O",
        tdsRateBps: 10,
        cumulativeAmountCreditedPaise: 1_000_000,
        tdsAmountPaise: 1_000,
        isReversal: false,
        isReportedInForm26Q: false,
        payout: {
          id: "po_1",
          amountPaise: 1_000_000,
          tdsCreditPaise: 0,
          status: "COMPLETED",
        },
        orgPayout: null,
      },
      {
        expertProfileId: "c1",
        organizationId: null,
        tdsSection: "194O",
        tdsRateBps: 10,
        cumulativeAmountCreditedPaise: 1_300_000,
        tdsAmountPaise: 300,
        isReversal: false,
        isReportedInForm26Q: false,
        payout: null,
        orgPayout: null,
      },
      {
        expertProfileId: "c1",
        organizationId: null,
        tdsSection: "194O",
        tdsRateBps: 10,
        cumulativeAmountCreditedPaise: 1_100_000,
        tdsAmountPaise: -200,
        isReversal: true,
        isReportedInForm26Q: false,
        payout: {
          id: "po_failed",
          amountPaise: 200_000,
          tdsCreditPaise: 0,
          status: "FAILED",
        },
        orgPayout: null,
      },
    ]);

    const rows = buildSourceRows(
      byDeductee,
      new Map(),
      new Map(),
      new Map([["194O", "1005"]]),
    );
    const primaryRow = rows.find((r) => !r.isReversal);
    expect(primaryRow?.amountCreditedPaise).toBe(1_300_000);
    expect(primaryRow?.tdsDeductedPaise).toBe(1_300);
  });

  it("keeps each record's section: one PAN withheld under 194O and 194J files a line per section, a reversal against its own", () => {
    const record = (
      tdsSection: string,
      payoutId: string,
      over: { tdsAmountPaise?: number; isReversal?: boolean; cum: number },
    ) => ({
      expertProfileId: "c1",
      organizationId: null,
      tdsSection,
      tdsRateBps: tdsSection === "194J" ? 1_000 : 10,
      cumulativeAmountCreditedPaise: over.cum,
      tdsAmountPaise: over.tdsAmountPaise ?? 100,
      isReversal: over.isReversal ?? false,
      isReportedInForm26Q: false,
      payout: {
        id: payoutId,
        amountPaise: tdsSection === "194J" ? 1_000 : 100_000,
        tdsCreditPaise: 0,
        status: "COMPLETED",
      },
      orgPayout: null,
    });
    const byDeductee = accumulateByDeductee([
      record("194O", "po_o", { cum: 100_000 }),
      record("194J", "po_j", { cum: 101_000 }),
      record("194J", "po_j", {
        cum: 100_500,
        tdsAmountPaise: -50,
        isReversal: true,
      }),
    ]);

    const rows = buildSourceRows(
      byDeductee,
      new Map(),
      new Map([
        [
          tdsDeducteeKey("EXPERT", "c1"),
          { name: "C One", panEncrypted: null, panLast4: "1234", gstin: null },
        ],
      ]),
      new Map([
        ["194O", "1035"],
        ["194J", "1027"],
      ]),
    );
    const draft = buildTdsReturnDraft(rows, "2026-27", 2);

    const line = (section: string) =>
      draft.deductees.find((d) => d.tdsSection === section);
    expect(draft.deductees).toHaveLength(2);
    expect(line("194O")).toMatchObject({
      paymentCode: "1035",
      deducteePanLast4: "1234",
      amountCreditedPaise: 100_000,
      deductionsPaise: 100,
      reversalsPaise: 0,
    });
    expect(line("194J")).toMatchObject({
      paymentCode: "1027",
      deducteePanLast4: "1234",
      amountCreditedPaise: 500,
      deductionsPaise: 100,
      reversalsPaise: -50,
    });
  });

  it("a reversal, which copies its original's cumulative, does not rewind the cumulative a later legacy record's credit is measured from", () => {
    const legacy = (
      tdsSection: string,
      cum: number,
      tdsAmountPaise: number,
      over: { isReversal?: boolean; isReportedInForm26Q?: boolean } = {},
    ) => ({
      expertProfileId: "c1",
      organizationId: null,
      tdsSection,
      tdsRateBps: tdsSection === "194J" ? 1_000 : 10,
      cumulativeAmountCreditedPaise: cum,
      tdsAmountPaise,
      isReversal: over.isReversal ?? false,
      isReportedInForm26Q: over.isReportedInForm26Q ?? false,
      payout: null,
      orgPayout: null,
    });
    // An earlier, already reported ₹1,200 credit; then ₹300 under 194-O, ₹10
    // under 194J, a ₹100 194-O reversal stamped with the 194-O record's ₹1,500
    // cumulative, and ₹5 more under 194J at ₹1,515.
    const byDeductee = accumulateByDeductee([
      legacy("194O", 120_000, 120, { isReportedInForm26Q: true }),
      legacy("194O", 150_000, 30),
      legacy("194J", 151_000, 100),
      legacy("194O", 150_000, -10, { isReversal: true }),
      legacy("194J", 151_500, 50),
    ]);
    const rows = buildSourceRows(
      byDeductee,
      new Map([[tdsDeducteeKey("EXPERT", "c1"), 50_000]]),
      new Map(),
      new Map([
        ["194O", "1035"],
        ["194J", "1027"],
      ]),
    );
    const csv = buildTdsReturnCsv(
      buildTdsReturnDraft(rows, "2026-27", 2),
      new Map([[tdsDeducteeKey("EXPERT", "c1"), "ABCDE1234F"]]),
    );

    const credited = (section: string) =>
      csv
        .split("\n")
        .find(
          (line) => line.split(",")[3] === section && line.endsWith(",false"),
        )
        ?.split(",")[5];
    expect(credited("194O")).toBe("20000");
    expect(credited("194J")).toBe("1500");
  });

  it("credits nothing on a line whose only record reverses a filed deduction of an earlier year, whatever running total the reversal copies", () => {
    // ₹10 given back in FY 2026-27 on a payout filed in FY 2025-26, whose running total stood at ₹8,00,000.
    const byDeductee = accumulateByDeductee([
      {
        expertProfileId: "c1",
        organizationId: null,
        tdsSection: "194O",
        tdsRateBps: 10,
        cumulativeAmountCreditedPaise: 80_000_000,
        tdsAmountPaise: -1_000,
        isReversal: true,
        isReportedInForm26Q: false,
        payout: {
          id: "po_1",
          amountPaise: 1_000_000,
          tdsCreditPaise: 0,
          status: "COMPLETED",
        },
        orgPayout: null,
      },
    ]);
    const rows = buildSourceRows(
      byDeductee,
      new Map(),
      new Map(),
      new Map([["194O", "1035"]]),
    );
    expect(buildTdsReturnDraft(rows, "2026-27", 1).deductees).toEqual([
      expect.objectContaining({
        tdsSection: "194O",
        paymentCode: "1035",
        amountCreditedPaise: 0,
        deductionsPaise: 0,
        reversalsPaise: -1_000,
      }),
    ]);
  });

  it("measures a later quarter's credit from the year's own running total, not from the earlier year's total a reversal copied", () => {
    // Q1: ₹10 given back on a payout of last year, whose running total was ₹8,00,000.
    // Q2: a new ₹50,000 credit brings this year's running total to ₹50,000.
    const record = (
      quarter: number,
      cumulativePaise: number,
      tdsPaise: number,
      isReversal: boolean,
    ) => ({
      id: `r${quarter}`,
      quarter,
      expertProfileId: "c1",
      organizationId: null,
      tdsSection: "194O",
      tdsRateBps: 10,
      cumulativeAmountCreditedPaise: cumulativePaise,
      tdsAmountPaise: tdsPaise,
      isReversal,
      isReportedInForm26Q: false,
      payout: null,
      orgPayout: null,
    });
    const yearRecords = [
      record(1, 80_000_000, -1_000, true),
      record(2, 5_000_000, 5_000, false),
    ] as unknown as Parameters<typeof quarterCredits>[0];

    expect(runningTotalsBefore(yearRecords, 2)).toEqual(new Map());
    expect(quarterCredits(yearRecords, 2)).toEqual(
      new Map([["EXPERT:c1", 5_000_000]]),
    );
  });

  it.each([
    ["with a payout of its own that quarter", 5_000_000, 6_000_000],
    ["with nothing else that quarter", 0, 1_000_000],
  ])(
    "pay given back after a corrected ruling is a credit again in its own quarter, %s",
    (_case, paidInQ4, creditedInQ4) => {
      const payout = (id: string, amountPaise: number) => ({
        id,
        amountPaise,
        tdsCreditPaise: 0,
        status: "COMPLETED",
      });
      const record = (
        quarter: number,
        tdsAmountPaise: number,
        isReversal: boolean,
        cited: ReturnType<typeof payout>,
        cumulative: number,
      ) => ({
        id: `${quarter}:${tdsAmountPaise}`,
        quarter,
        expertProfileId: "c1",
        organizationId: null,
        tdsSection: "194O",
        tdsRateBps: 10,
        cumulativeAmountCreditedPaise: cumulative,
        tdsAmountPaise,
        isReversal,
        isReportedInForm26Q: false,
        payout: cited,
        orgPayout: null,
      });
      // Q3: ₹30,000 paid, ₹10,000 of it taken back. Q4: the ruling gives that ₹10,000 back, with its ₹10 of tax.
      const first = payout("p1", 3_000_000);
      const yearRecords = [
        record(3, 3_000, false, first, 83_000_000),
        record(3, -1_000, true, first, 83_000_000),
        record(4, 1_000, true, first, 83_000_000),
        ...(paidInQ4
          ? [record(4, 5_000, false, payout("p2", paidInQ4), 88_000_000)]
          : []),
      ] as unknown as Parameters<typeof quarterCredits>[0];

      expect(quarterCredits(yearRecords, 3)).toEqual(
        new Map([["EXPERT:c1", 2_000_000]]),
      );
      expect(quarterCredits(yearRecords, 4)).toEqual(
        new Map([["EXPERT:c1", creditedInQ4]]),
      );
    },
  );

  it("leaves a filed credit out of a later export of the quarter, linked to a payout or not", () => {
    const record = (
      expertProfileId: string,
      cum: number,
      over: { filed: boolean; payoutId?: string },
    ) => ({
      expertProfileId,
      organizationId: null,
      tdsSection: "194O",
      tdsRateBps: 10,
      cumulativeAmountCreditedPaise: cum,
      tdsAmountPaise: 1_000,
      isReversal: false,
      isReportedInForm26Q: over.filed,
      payout: over.payoutId
        ? {
            id: over.payoutId,
            amountPaise: 1_000_000,
            tdsCreditPaise: 0,
            status: "COMPLETED",
          }
        : null,
      orgPayout: null,
    });
    const rows = buildSourceRows(
      accumulateByDeductee([
        record("filed", 1_000_000, { filed: true, payoutId: "po_1" }),
        record("late", 1_000_000, { filed: true }),
        record("late", 2_000_000, { filed: false }),
      ]),
      new Map(),
      new Map(),
      new Map([["194O", "1035"]]),
    );
    expect(rows.map((r) => [r.deducteeId, r.amountCreditedPaise])).toEqual([
      ["late", 1_000_000],
    ]);
  });

  it("clamps negative rawCreditedPaise to 0 when reversal base exceeds quarter payouts", () => {
    const byDeductee = accumulateByDeductee([
      {
        expertProfileId: "c1",
        organizationId: null,
        tdsSection: "194O",
        tdsRateBps: 10,
        cumulativeAmountCreditedPaise: 500_000,
        tdsAmountPaise: 500,
        isReversal: false,
        isReportedInForm26Q: false,
        payout: {
          id: "po_1",
          amountPaise: 500_000,
          tdsCreditPaise: 0,
          status: "COMPLETED",
        },
        orgPayout: null,
      },
      {
        expertProfileId: "c1",
        organizationId: null,
        tdsSection: "194O",
        tdsRateBps: 10,
        cumulativeAmountCreditedPaise: 0,
        tdsAmountPaise: -800,
        isReversal: true,
        isReportedInForm26Q: false,
        payout: {
          id: "po_1",
          amountPaise: 500_000,
          tdsCreditPaise: 0,
          status: "COMPLETED",
        },
        orgPayout: null,
      },
    ]);

    const rows = buildSourceRows(
      byDeductee,
      new Map(),
      new Map(),
      new Map([["194O", "1005"]]),
    );
    const primaryRow = rows.find((r) => !r.isReversal);
    expect(primaryRow?.amountCreditedPaise).toBe(0);
  });
});

describe("loadPaymentCodesBySection", () => {
  const draftFor = async (financialYear: string, quarter: number) => {
    const byDeductee = accumulateByDeductee([
      {
        expertProfileId: "c1",
        organizationId: null,
        tdsSection: "194O",
        tdsRateBps: 10,
        cumulativeAmountCreditedPaise: 1_000_000,
        tdsAmountPaise: 1_000,
        isReversal: false,
        isReportedInForm26Q: false,
        payout: {
          id: "po_1",
          amountPaise: 1_000_000,
          tdsCreditPaise: 0,
          status: "COMPLETED",
        },
        orgPayout: null,
      },
    ]);
    const codes = await loadPaymentCodesBySection(
      ["194O"],
      financialYear,
      quarter,
    );
    const rows = buildSourceRows(byDeductee, new Map(), new Map(), codes);
    return buildTdsReturnDraft(rows, financialYear, quarter);
  };

  it("finds the 393-8(v) code for a 194O record after the cutover, and the 194O row before it", async () => {
    const fy2627 = await draftFor("2026-27", 2);
    expect(fy2627.deductees[0]).toMatchObject({
      tdsSection: "194O",
      paymentCode: "1035",
    });
    expect(fy2627.warnings.join(" ")).not.toMatch(/payment code/);

    const fy2526 = await draftFor("2025-26", 4);
    expect(fy2526.deductees[0]?.paymentCode).toBeNull();
  });
});
