/**
 * @vitest-environment node
 */

/**
 * Live TDS derivation — covers the precedence rules the audit team will
 * inspect first when a quarterly Form 26Q / 27Q reconciliation kicks
 * back. Each case mirrors a row the cron at
 * `jobs/compliance/derive-tds-msme.ts` will encounter in production.
 */

import { describe, expect, it, vi } from "vitest";
import {
  computeTdsForPayout,
  isValidPan,
  NO_PAN_BPS_194O,
  NO_PAN_RATE_194O,
  PAN_FALLBACK_BPS,
  resolveEffectiveTdsRate,
  TDS_SECTION_DEFAULT_BPS,
  TDS_SECTION_DEFAULTS,
  type TdsConsultantInput,
} from "@/lib/compliance/tds";

const panOnFile: TdsConsultantInput = { panOnFile: true };

describe("computeTdsForPayout — the standard 194-O path", () => {
  it("a resident payee with a PAN on file and gross ₹10,000 is withheld at the resolved 194-O rate", () => {
    const result = computeTdsForPayout({
      grossAmountPaise: 1_000_000,
      consultant: panOnFile,
    });
    expect(result.tdsSection).toBe("194O");
    expect(result.tdsRate).toBe(TDS_SECTION_DEFAULTS["194O"]);
    expect(result.tdsAmountPaise).toBe(1_000);
    expect(result.fallbackApplied).toBe(false);
    expect(result.reason).toMatch(/194O/);
  });

  it("uses a DB-resolved rate when one is passed", () => {
    const result = computeTdsForPayout({
      grossAmountPaise: 1_000_000,
      consultant: panOnFile,
      resolvedRate: { rateBps: 20, noPanRateBps: 500 },
    });
    expect(result.rateAppliedBps).toBe(20);
    expect(result.tdsAmountPaise).toBe(2_000);
  });

  it("takes no certificate, section or country input: extra keys never change the 194-O rate", () => {
    const legacyShape = {
      panOnFile: true,
      tdsSection: "194J",
      tdsRateBps: 50,
      tdsLowerRateCert: "CERT-2025-00042",
      residencyStatus: "NON_RESIDENT",
      providerCountry: "US",
    };
    const result = computeTdsForPayout({
      grossAmountPaise: 1_000_000,
      consultant: legacyShape,
    });
    expect(result.tdsSection).toBe("194O");
    expect(result.rateAppliedBps).toBe(10);
    expect(result.tdsAmountPaise).toBe(1_000);
    expect(Object.keys(result)).not.toContain("dtaaRateApplied");
  });
});

describe("computeTdsForPayout — PAN fallback (Section 194-O no-PAN carve-out)", () => {
  it("withholds 5% of gross ₹10,000 when no PAN is on file", () => {
    const result = computeTdsForPayout({
      grossAmountPaise: 1_000_000,
      consultant: {},
    });
    expect(result.tdsRate).toBe(NO_PAN_RATE_194O);
    expect(result.tdsAmountPaise).toBe(50_000);
    expect(result.fallbackApplied).toBe(true);
    expect(result.reason).toMatch(/194-O no-PAN fallback/i);
  });

  it("withholds 5% when panOnFile is false", () => {
    const result = computeTdsForPayout({
      grossAmountPaise: 100_000,
      consultant: { panOnFile: false },
    });
    expect(result.tdsAmountPaise).toBe(5_000);
    expect(result.fallbackApplied).toBe(true);
  });
});

describe("isValidPan", () => {
  it("accepts a well-formed PAN", () => {
    expect(isValidPan("ABCDE1234F")).toBe(true);
  });
  it("rejects null / empty / mis-shapen values", () => {
    expect(isValidPan(null)).toBe(false);
    expect(isValidPan(undefined)).toBe(false);
    expect(isValidPan("")).toBe(false);
    expect(isValidPan("abcde1234f")).toBe(false); // lowercase
    expect(isValidPan("ABCDE12345")).toBe(false); // wrong shape
  });
});

describe("Integer basis-point math & resolveEffectiveTdsRate (#1368, #1367)", () => {
  it("exposes integer basis-point constants and populates rateAppliedBps on computeTdsForPayout", () => {
    expect(TDS_SECTION_DEFAULT_BPS["194O"]).toBe(10);
    expect(TDS_SECTION_DEFAULT_BPS["194J"]).toBe(1000);
    expect(NO_PAN_BPS_194O).toBe(500);
    expect(PAN_FALLBACK_BPS).toBe(2000);

    const res = computeTdsForPayout({
      grossAmountPaise: 505_000, // 505_000 * 10 / 10_000 = 505p
      consultant: panOnFile,
    });
    expect(res.rateAppliedBps).toBe(10);
    expect(res.rateApplied).toBe(0.001);
    expect(res.tdsAmountPaise).toBe(505);
  });

  it("resolves effective TDS rate from DB TDSRate row and falls back to static defaults", async () => {
    const findFirst = vi.fn().mockResolvedValueOnce({
      lawCode: "IT2025",
      rateBps: 20,
      noPanRateBps: 500,
      thresholdPaise: BigInt(6_000_000),
      paymentCode: "1005",
    });
    const fromDb = await resolveEffectiveTdsRate(
      { tdsRate: { findFirst } },
      "194O",
      new Date("2026-06-01T00:00:00Z"),
    );
    expect(fromDb).toMatchObject({
      section: "194O",
      lawCode: "IT2025",
      rateBps: 20,
      thresholdPaise: BigInt(6_000_000),
      paymentCode: "1005",
      source: "db",
    });
    expect(findFirst).toHaveBeenCalledTimes(1);

    findFirst.mockResolvedValueOnce(null);
    const fallback = await resolveEffectiveTdsRate(
      { tdsRate: { findFirst } },
      "194O",
      new Date("2026-06-01T00:00:00Z"),
    );
    expect(fallback).toMatchObject({
      section: "194O",
      rateBps: 10,
      thresholdPaise: BigInt(50_000_000),
      source: "default",
    });

    const fallback194J = await resolveEffectiveTdsRate(
      null,
      "194J",
      new Date("2025-12-01T00:00:00Z"),
    );
    expect(fallback194J).toMatchObject({
      section: "194J",
      lawCode: "IT1961",
      rateBps: 1000,
      noPanRateBps: 2000,
      thresholdPaise: BigInt(3_000_000),
      source: "default",
    });

    const fallback194C = await resolveEffectiveTdsRate(
      null,
      "194C",
      new Date("2026-06-01T00:00:00Z"),
    );
    expect(fallback194C).toMatchObject({
      section: "194C",
      lawCode: "IT2025",
      rateBps: 200,
      thresholdPaise: null,
      source: "default",
    });
  });

  it("rethrows serialization/aborted-tx errors (P2034 / 25P02) and live-client DB failures while falling back on non-client mock errors", async () => {
    const p2034Err = Object.assign(new Error("Serialization failure"), {
      code: "P2034",
    });
    await expect(
      resolveEffectiveTdsRate(
        { tdsRate: { findFirst: vi.fn().mockRejectedValueOnce(p2034Err) } },
        "194O",
      ),
    ).rejects.toThrow("Serialization failure");

    const abortedTxErr = new Error(
      "current transaction is aborted, commands ignored until end of transaction block (25P02)",
    );
    await expect(
      resolveEffectiveTdsRate(
        {
          tdsRate: { findFirst: vi.fn().mockRejectedValueOnce(abortedTxErr) },
        },
        "194O",
      ),
    ).rejects.toThrow("25P02");

    const liveClientErr = new Error("connection reset");
    await expect(
      resolveEffectiveTdsRate(
        {
          $executeRawUnsafe: vi.fn(),
          tdsRate: {
            findFirst: vi.fn().mockRejectedValueOnce(liveClientErr),
          },
        } as unknown as Parameters<typeof resolveEffectiveTdsRate>[0],
        "194O",
      ),
    ).rejects.toThrow("connection reset");

    const mockFallback = await resolveEffectiveTdsRate(
      {
        tdsRate: {
          findFirst: vi.fn().mockRejectedValueOnce(new Error("stub error")),
        },
      },
      "194O",
      new Date("2026-06-01T00:00:00Z"),
    );
    expect(mockFallback.source).toBe("default");
    expect(mockFallback.rateBps).toBe(10);
  });
});
