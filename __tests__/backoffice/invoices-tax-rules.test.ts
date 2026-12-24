/**
 * @vitest-environment node
 */

/**
 * The rules under Invoices & tax that need no database: an India month's
 * instants, which quarters count as waiting to be filed, the quarter the TDS
 * tab opens on, and the year summary file, whose text must not change.
 */

import { describe, expect, it } from "vitest";
import {
  yearSummaryCsv,
  type ConsultantBreakdown,
} from "../../components/dashboard/backoffice/tds/year-summary-export";
import {
  istMonthRange,
  listMonthSchema,
  readListMonth,
} from "../../lib/backoffice/list-date-range";
import {
  closedUnfiledQuarters,
  foldQuarterDeductees,
  wholeDeducteeGroups,
} from "../../lib/backoffice/tds-quarter";
import {
  getCurrentFY,
  getCurrentQuarter,
  recentFinancialYears,
} from "../../lib/backoffice/tds-schemas";

describe("an India calendar month", () => {
  it("runs from 00:00 IST on its first day to 00:00 IST on the next month's", () => {
    expect(istMonthRange("2026-10")).toEqual({
      gte: new Date("2026-09-30T18:30:00.000Z"),
      lt: new Date("2026-10-31T18:30:00.000Z"),
    });
    // December closes in the next calendar year.
    expect(istMonthRange("2026-12")).toEqual({
      gte: new Date("2026-11-30T18:30:00.000Z"),
      lt: new Date("2026-12-31T18:30:00.000Z"),
    });
  });

  it("is typed as YYYY-MM and nothing else", () => {
    expect(listMonthSchema.safeParse("2026-01").success).toBe(true);
    for (const bad of ["2026-13", "2026-00", "2026-1", "26-10", "2026-10-01"]) {
      expect(listMonthSchema.safeParse(bad).success).toBe(false);
    }
    expect(readListMonth("2026-10")).toBe("2026-10");
    expect(readListMonth("2026-13")).toBeUndefined();
    expect(readListMonth(null)).toBeUndefined();
  });
});

describe("the TDS period", () => {
  it.each([
    // 23:59 IST on 30 June is still Q1; a minute later Q2 opens.
    ["2026-06-30T18:29:00.000Z", "2026-27", 1],
    ["2026-06-30T18:30:00.000Z", "2026-27", 2],
    ["2026-12-31T18:30:00.000Z", "2026-27", 4],
    // 00:00 IST on 1 April opens the next year's Q1.
    ["2027-03-31T18:29:00.000Z", "2026-27", 4],
    ["2027-03-31T18:30:00.000Z", "2027-28", 1],
  ])("at %s India is in FY %s Q%i", (at, fy, quarter) => {
    const now = new Date(at);
    expect(getCurrentFY(now)).toBe(fy);
    expect(getCurrentQuarter(now)).toBe(quarter);
  });

  it("offers this financial year and the two before it", () => {
    expect(recentFinancialYears(new Date("2026-11-15T06:00:00.000Z"))).toEqual([
      "2026-27",
      "2025-26",
      "2024-25",
    ]);
  });
});

describe("quarters waiting to be filed", () => {
  const group = (financialYear: string, quarter: number, recordCount = 2) => ({
    financialYear,
    quarter,
    tdsPaise: 10_000,
    recordCount,
  });

  it("are the ones that ended before now in India, oldest first", () => {
    const groups = [
      group("2026-27", 3),
      group("2026-27", 1),
      group("2025-26", 4),
      group("2026-27", 2),
    ];
    // 00:00 IST on 1 October 2026: Q3 has just opened, so Q2 has just closed.
    const due = closedUnfiledQuarters(
      groups,
      new Date("2026-09-30T18:30:00.000Z"),
    );
    expect(due.map((q) => `${q.financialYear} Q${q.quarter}`)).toEqual([
      "2025-26 Q4",
      "2026-27 Q1",
      "2026-27 Q2",
    ]);
    // A minute earlier Q2 is still open and cannot be filed.
    const before = closedUnfiledQuarters(
      groups,
      new Date("2026-09-30T18:29:00.000Z"),
    );
    expect(before.map((q) => `${q.financialYear} Q${q.quarter}`)).toEqual([
      "2025-26 Q4",
      "2026-27 Q1",
    ]);
  });

  it("leave out a quarter with no unfiled record", () => {
    expect(
      closedUnfiledQuarters(
        [group("2026-27", 1, 0)],
        new Date("2026-11-15T06:00:00.000Z"),
      ),
    ).toEqual([]);
  });
});

describe("a quarter's deductees", () => {
  const records = {
    tdsSection: "194O",
    challanNumber: null,
    certificateNumber: null,
    isReportedInForm26Q: false,
  };

  it("credit each deductee the rise in their year-to-date figure, never less than nothing", () => {
    const rows = foldQuarterDeductees(
      [
        {
          ...records,
          expertProfileId: "cp-a",
          organizationId: null,
          tdsPaise: 30_000,
          creditedToDatePaise: 9_000_000,
          recordCount: 2,
        },
        {
          ...records,
          expertProfileId: "cp-b",
          organizationId: null,
          tdsPaise: -1_000,
          // A reversal alone can leave the figure below the earlier quarter's.
          creditedToDatePaise: 2_000_000,
          recordCount: 1,
        },
      ],
      [
        {
          expertProfileId: "cp-a",
          organizationId: null,
          creditedToDatePaise: 5_000_000,
        },
        {
          expertProfileId: "cp-b",
          organizationId: null,
          creditedToDatePaise: 2_500_000,
        },
      ],
    );
    expect(rows.map((r) => [r.id, r.creditedPaise, r.tdsPaise])).toEqual([
      ["expert:cp-a", 4_000_000, 30_000],
      ["expert:cp-b", 0, -1_000],
    ]);
  });

  it("list each stored section, challan and certificate once, in order", () => {
    const [row] = foldQuarterDeductees(
      [
        {
          expertProfileId: null,
          organizationId: "org-1",
          tdsSection: "194O",
          challanNumber: "B/2",
          certificateNumber: "CERT-1",
          isReportedInForm26Q: true,
          tdsPaise: 100,
          creditedToDatePaise: 1_000,
          recordCount: 1,
        },
        {
          expertProfileId: null,
          organizationId: "org-1",
          tdsSection: "194J",
          challanNumber: "A/1",
          certificateNumber: "CERT-1",
          isReportedInForm26Q: false,
          tdsPaise: 200,
          creditedToDatePaise: 2_000,
          recordCount: 2,
        },
      ],
      [],
    );
    expect(row).toMatchObject({
      id: "org:org-1",
      kind: "ORGANIZATION",
      sections: ["194J", "194O"],
      challans: ["A/1", "B/2"],
      certificates: ["CERT-1"],
      tdsPaise: 300,
      creditedPaise: 2_000,
      recordCount: 3,
      unfiledCount: 2,
    });
  });
});

describe("a quarter read that took one group past its cap", () => {
  const expert = (expertProfileId: string) => ({
    expertProfileId,
    organizationId: null,
  });
  const org = (organizationId: string) => ({
    expertProfileId: null,
    organizationId,
  });

  it("keeps every group of a read within the cap", () => {
    const groups = [expert("a"), expert("a"), org("o")];
    expect(wholeDeducteeGroups(groups, 3)).toEqual({ groups, capped: false });
  });

  it("leaves out the deductee the cap cut through, whole", () => {
    expect(
      wholeDeducteeGroups(
        [expert("a"), expert("b"), expert("b"), expert("b")],
        3,
      ),
    ).toEqual({ groups: [expert("a")], capped: true });
  });

  it("keeps every deductee inside the cap when the extra group starts another", () => {
    expect(
      wholeDeducteeGroups([expert("a"), expert("b"), org("o")], 2),
    ).toEqual({ groups: [expert("a"), expert("b")], capped: true });
  });
});

describe("the year summary file", () => {
  const deductee = (
    overrides: Partial<ConsultantBreakdown>,
  ): ConsultantBreakdown => ({
    deducteeKey: "consultant:cp-a",
    expertProfileId: "cp-a",
    organizationId: null,
    userId: "user-a",
    consultantName: "Asha Rao",
    consultantEmail: "asha@example.test",
    panLast4: "234F",
    isPanVerified: true,
    totalCredited: 9_000_000,
    totalTDS: 35_000,
    recordCount: 3,
    allFiled: false,
    ...overrides,
  });

  it("keeps its header, columns, quoting and line ends exactly", () => {
    const text = yearSummaryCsv("2026-27", [
      deductee({}),
      deductee({
        consultantName: '=cmd "x"',
        consultantEmail: null,
        userId: null,
        expertProfileId: "cp-b",
        panLast4: null,
        totalCredited: 1_000_000,
        totalTDS: -500,
        recordCount: 1,
        allFiled: true,
      }),
      deductee({ consultantName: null, userId: null, expertProfileId: null }),
    ]);
    expect(text).toBe(
      [
        '"Financial Year","Consultant Name","Email","User ID","Masked PAN","Total Credited (INR)","TDS Deducted (INR)","Deduction Count","Form 26Q (Form 140) Status"',
        '"2026-27","Asha Rao","asha@example.test","user-a","XXXXXX234F","90000.00","350.00","3","Pending"',
        '"2026-27","\'=cmd ""x""","","cp-b","Missing","10000.00","-5.00","1","Filed"',
        '"2026-27","Unnamed Expert","asha@example.test","","XXXXXX234F","90000.00","350.00","3","Pending"',
      ].join("\n"),
    );
  });

  it("guards a name whose formula follows a leading space or line feed", () => {
    const [, spaced, fed] = yearSummaryCsv("2026-27", [
      deductee({ consultantName: " =HYPERLINK(1)" }),
      deductee({ consultantName: "\n@SUM(A1)" }),
    ]).split('\n"2026-27"');
    expect(spaced.startsWith(`,"' =HYPERLINK(1)",`)).toBe(true);
    expect(fed.startsWith(`,"'\n@SUM(A1)",`)).toBe(true);
  });

  it("is the header alone for a year with no deductee", () => {
    expect(yearSummaryCsv("2026-27", []).split("\n")).toHaveLength(1);
  });
});
