/**
 * Imported for its effect, ahead of the module under test: no booking has an
 * open payment dispute, so no placing door refuses for one.
 */
import { vi } from "vitest";
vi.mock("../../lib/payments/dispute-guard", () => ({
  bookingIsFrozen: vi.fn(async () => false),
  hasActiveDisputeForAppointment: vi.fn(async () => false),
  DISPUTE_FREEZE_REFUSAL: "frozen",
}));
