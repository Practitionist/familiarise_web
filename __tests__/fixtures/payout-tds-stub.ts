/**
 * Imported for its effect, ahead of `processApprovedPayouts`: TDS is the
 * 2026-27 year with nothing paid to date and the ₹50,000 threshold.
 */
import { vi } from "vitest";
vi.mock("../../lib/payments/tax/tds-service", () => ({
  getCurrentFYCumulativePayments: vi.fn().mockResolvedValue(0),
  getFYDateRange: vi.fn().mockReturnValue({
    start: new Date("2026-04-01T00:00:00+05:30"),
    end: new Date("2027-04-01T00:00:00+05:30"),
  }),
  getIndianFinancialYear: vi.fn().mockReturnValue("2026-27"),
  recordTDSDeduction: vi.fn(),
  TDS_THRESHOLD_PAISE: 5_000_000,
}));
