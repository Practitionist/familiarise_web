/**
 * Regression tests for the enterprise-audit fixes in #1132.
 *
 * Each block below encodes a defect that shipped and survived review, so the
 * test is written against the behaviour that was wrong rather than against the
 * implementation that now happens to be right.
 */

import { describe, expect, it, vi } from "vitest";
import { deriveGstBreakdown } from "@/lib/compliance/gst";
import { numericStateCode } from "@/lib/compliance/state-codes";
import {
  ageInYears,
  isAdult,
  AGE_OF_MAJORITY,
  UNDER_AGE_MESSAGE,
  DateOfBirthSchema,
} from "@/lib/compliance/age";

import {
  resolve194OTaxablePaise,
  settle194OWithholding,
  TDS_194O_EXEMPTION_PAISE,
} from "@/lib/compliance/tds-194o";

describe("GST place of supply (#1132)", () => {
  // The bug: the seller side is env-sourced alpha ("KA") and the buyer side is
  // written numeric ("29"), so `buyerStateCode === supplierStateCode` was never
  // true and the intra-state branch was unreachable dead code.
  it("treats alpha KA and numeric 29 as the same state", () => {
    const r = deriveGstBreakdown({
      subtotalPaise: 100_000,
      supplierStateCode: "KA",
      buyerStateCode: "29",
      buyerCountry: "IN",
    });
    expect(r.reason).toBe("INTRA_STATE_CGST_SGST");
    expect(r.igstPaise).toBe(0);
    expect(r.cgstPaise + r.sgstPaise).toBe(18_000);
  });

  it("still charges IGST across genuinely different states", () => {
    const r = deriveGstBreakdown({
      subtotalPaise: 100_000,
      supplierStateCode: "KA", // 29
      buyerStateCode: "27", // MH
      buyerCountry: "IN",
    });
    expect(r.reason).toBe("INTER_STATE_IGST");
    expect(r.igstPaise).toBe(18_000);
    expect(r.cgstPaise + r.sgstPaise).toBe(0);
  });

  it("prefers the GSTIN prefix over a stored state code", () => {
    const r = deriveGstBreakdown({
      subtotalPaise: 100_000,
      supplierStateCode: "KA",
      buyerStateCode: "27", // stale/incorrect
      buyerGstin: "29AAFCF1234Q1ZN", // authoritative: Karnataka
      buyerCountry: "IN",
    });
    expect(r.reason).toBe("INTRA_STATE_CGST_SGST");
  });

  it("falls back to IGST and flags it when the buyer state cannot be resolved", () => {
    const r = deriveGstBreakdown({
      subtotalPaise: 100_000,
      supplierStateCode: "KA",
      buyerStateCode: "NOT_A_STATE",
      buyerCountry: "IN",
    });
    // An unmappable code must read as unknown, never as a real inter-state
    // supply and never as a match.
    expect(r.reason).toBe("IGST_STATE_UNKNOWN");
    expect(r.igstPaise).toBe(18_000);
  });

  it("keeps CGST and SGST summing exactly to the tax on odd amounts", () => {
    const r = deriveGstBreakdown({
      subtotalPaise: 100_001,
      supplierStateCode: "29",
      buyerStateCode: "29",
      buyerCountry: "IN",
    });
    expect(r.cgstPaise + r.sgstPaise).toBe(r.totalPaise - r.subtotalPaise);
  });

  // #1132 review — placeOfSupply was read off the raw input while the tax legs
  // used the resolved code, so an invoice could declare one state and be taxed
  // under another.
  it("reports the resolved place of supply, not the raw input", () => {
    const r = deriveGstBreakdown({
      subtotalPaise: 100_000,
      supplierStateCode: "KA",
      buyerStateCode: "27",
      buyerGstin: "29AAFCF1234Q1ZN",
      buyerCountry: "IN",
    });
    expect(r.placeOfSupply).toBe("29");
    expect(r.reason).toBe("INTRA_STATE_CGST_SGST");
  });

  it("reports an unresolvable buyer state as no place of supply", () => {
    const r = deriveGstBreakdown({
      subtotalPaise: 100_000,
      supplierStateCode: "KA",
      buyerStateCode: "ZZ",
      buyerCountry: "IN",
    });
    expect(r.placeOfSupply).toBeNull();
    expect(r.reason).toBe("IGST_STATE_UNKNOWN");
  });

  // An unresolvable SUPPLIER state also fails the intra-state test, so calling
  // the result INTER_STATE_IGST recorded an unverified classification.
  it("flags an unresolvable supplier state as unknown, not inter-state", () => {
    const r = deriveGstBreakdown({
      subtotalPaise: 100_000,
      supplierStateCode: "ZZ",
      buyerStateCode: "27",
      buyerCountry: "IN",
    });
    expect(r.reason).toBe("IGST_STATE_UNKNOWN");
  });

  it("leaves exports zero-rated under a valid FY LUT", () => {
    // #1230 — zero-rating now requires the platform LUT (Rule 96A); this pin
    // covers the compliant path. The no-LUT default is pinned in lut-gate.test.ts.
    // Clock frozen inside the fixture window (CR #1234).
    process.env.PLATFORM_LUT_NUMBER = "LUT/2627";
    process.env.PLATFORM_LUT_VALID_TILL = "2027-03-31";
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2027-03-31T12:00:00Z"));
    const r = deriveGstBreakdown({
      subtotalPaise: 100_000,
      supplierStateCode: "KA",
      buyerStateCode: null,
      buyerCountry: "US",
    });
    vi.useRealTimers();
    delete process.env.PLATFORM_LUT_NUMBER;
    delete process.env.PLATFORM_LUT_VALID_TILL;
    expect(r.reason).toBe("ZERO_RATED_EXPORT");
    expect(r.totalPaise).toBe(100_000);
  });
});

describe("numericStateCode", () => {
  it("maps alpha, passes through numeric, and rejects junk", () => {
    expect(numericStateCode(null, "KA")).toBe("29");
    expect(numericStateCode(null, "29")).toBe("29");
    expect(numericStateCode(null, " ka ")).toBe("29");
    expect(numericStateCode(null, "ZZ")).toBeNull();
    expect(numericStateCode(null, null)).toBeNull();
  });
});

describe("DPDP age gate (#1132)", () => {
  const asOf = new Date("2026-08-11T00:00:00Z");

  it("uses 18, not the COPPA 13, as the age of majority", () => {
    expect(AGE_OF_MAJORITY).toBe(18);
    // A 15-year-old was previously accepted with no check at all.
    expect(isAdult(new Date("2011-01-01T00:00:00Z"), asOf)).toBe(false);
  });

  it("counts an 18th birthday on the day itself", () => {
    expect(isAdult(new Date("2008-08-11T00:00:00Z"), asOf)).toBe(true);
    expect(isAdult(new Date("2008-08-12T00:00:00Z"), asOf)).toBe(false);
  });

  it("fails closed on missing, future and absurd dates", () => {
    expect(isAdult(null, asOf)).toBe(false);
    expect(isAdult(undefined, asOf)).toBe(false);
    expect(isAdult(new Date("2030-01-01T00:00:00Z"), asOf)).toBe(false);
    expect(isAdult(new Date("1850-01-01T00:00:00Z"), asOf)).toBe(false);
  });

  // #1132 review — `new Date("2001-02-29")` silently rolls to 2001-03-01
  // rather than throwing, so a typo became a different birthday. The calendar
  // check therefore has to run BEFORE conversion, which is what the schema's
  // string branch does; ageInYears itself only ever sees a parsed Date.
  it("rejects calendar dates that do not exist, at the schema boundary", () => {
    for (const bad of [
      "2001-02-29",
      "1990-04-31",
      "1990-13-01",
      "not a date",
    ]) {
      expect(DateOfBirthSchema.safeParse(bad).success).toBe(false);
    }
    // 2000 IS a leap year, and this one is old enough to be an adult.
    expect(DateOfBirthSchema.safeParse("2000-02-29").success).toBe(true);
  });

  it("accepts both the date-input and JSON round-trip string shapes", () => {
    expect(DateOfBirthSchema.safeParse("2000-06-15").success).toBe(true);
    expect(
      DateOfBirthSchema.safeParse("2000-06-15T00:00:00.000Z").success,
    ).toBe(true);
    expect(DateOfBirthSchema.safeParse(new Date("2000-06-15")).success).toBe(
      true,
    );
  });

  it("still applies the age gate to string input", () => {
    const parsed = DateOfBirthSchema.safeParse("2015-01-01");
    expect(parsed.success).toBe(false);
    const message = parsed.success ? null : parsed.error.issues[0].message;
    expect(message).toBe(UNDER_AGE_MESSAGE);
  });

  it("computes whole years correctly across a birthday boundary", () => {
    expect(ageInYears(new Date("2000-12-31T00:00:00Z"), asOf)).toBe(25);
    expect(ageInYears(new Date("2000-01-01T00:00:00Z"), asOf)).toBe(26);
  });
});

describe("Section 194-O taxable base (#1132)", () => {
  const FIVE_LAKH = TDS_194O_EXEMPTION_PAISE;

  it("uses 5,00,000 as the exemption, not the 50,000 194J figure", () => {
    expect(FIVE_LAKH).toBe(50_000_000);
  });

  it("exempts an individual with PAN below the limit", () => {
    const r = resolve194OTaxablePaise({
      grossBeforePaise: 0,
      grossThisPayoutPaise: 10_000_000, // ₹1L
      entityType: "INDIVIDUAL",
      panOnFile: true,
    });
    expect(r.taxablePaise).toBe(0);
  });

  // Whole-gross reading pending CA confirmation: ₹4,90,000 before + ₹20,000 now → base ₹5,10,000 (₹510 at 0.1 %).
  it.each(["INDIVIDUAL", "HUF"])(
    "taxes the whole year-to-date gross on the payout that crosses the exemption (%s)",
    (entityType) => {
      const r = resolve194OTaxablePaise({
        grossBeforePaise: 49_000_000,
        grossThisPayoutPaise: 2_000_000,
        entityType,
        panOnFile: true,
      });
      expect(r.taxablePaise).toBe(51_000_000);
    },
  );

  it("exempts a year-to-date gross of exactly ₹5,00,000", () => {
    const r = resolve194OTaxablePaise({
      grossBeforePaise: FIVE_LAKH - 2_000_000,
      grossThisPayoutPaise: 2_000_000,
      entityType: "INDIVIDUAL",
      panOnFile: true,
    });
    expect(r.taxablePaise).toBe(0);
  });

  it("keeps a year-to-date base after the crossing, for the caller to net against TDS already assigned", () => {
    const r = resolve194OTaxablePaise({
      grossBeforePaise: 51_000_000,
      grossThisPayoutPaise: 2_000_000,
      entityType: "INDIVIDUAL",
      panOnFile: true,
    });
    expect(r).toMatchObject({ taxablePaise: 53_000_000, yearToDate: true });
  });

  it.each([
    // ₹510 due, ₹300 of room: ₹300 now and ₹210 carried.
    [
      { dueTdsPaise: 51_000, carryInPaise: 0, capacityPaise: 30_000 },
      { withholdPaise: 30_000, creditPaise: 0, carryPaise: 21_000 },
    ],
    // The next payout owes ₹20 of its own and collects the ₹210.
    [
      { dueTdsPaise: 2_000, carryInPaise: 21_000, capacityPaise: 1_600_000 },
      { withholdPaise: 23_000, creditPaise: 0, carryPaise: -21_000 },
    ],
    // Refunds pulled the year back under ₹5L: ₹490 already withheld comes back.
    [
      { dueTdsPaise: -49_000, carryInPaise: 0, capacityPaise: 1_600_000 },
      { withholdPaise: 0, creditPaise: 49_000, carryPaise: 0 },
    ],
  ])("settles %o as %o", (input, expected) => {
    expect(settle194OWithholding(input)).toEqual(expected);
  });

  // The three limbs are conjunctive. Companies, firms and LLPs have NO
  // threshold under 194-O — withholding starts at the first rupee.
  it.each(["COMPANY", "LLP", "PARTNERSHIP"])(
    "gives %s no threshold even with PAN and a tiny amount",
    (entityType) => {
      const r = resolve194OTaxablePaise({
        grossBeforePaise: 0,
        grossThisPayoutPaise: 100_000,
        entityType,
        panOnFile: true,
      });
      expect(r.taxablePaise).toBe(100_000);
    },
  );

  it("withdraws the exemption when PAN is absent", () => {
    const r = resolve194OTaxablePaise({
      grossBeforePaise: 0,
      grossThisPayoutPaise: 100_000,
      entityType: "INDIVIDUAL",
      panOnFile: false,
    });
    expect(r.taxablePaise).toBe(100_000);
  });

  it("treats an unknown entity type as ineligible rather than exempt", () => {
    // Under-withholding is our s.201 liability; over-withholding the
    // consultant reclaims at assessment. Fail toward withholding.
    const r = resolve194OTaxablePaise({
      grossBeforePaise: 0,
      grossThisPayoutPaise: 100_000,
      entityType: null,
      panOnFile: true,
    });
    expect(r.taxablePaise).toBe(100_000);
  });
});
