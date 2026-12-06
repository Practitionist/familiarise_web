/**
 * Imported for its effect, ahead of the module under test: no booking has an
 * open payment dispute, so no placing door refuses for one.
 */
jest.mock("../../lib/payments/dispute-guard", () => ({
  bookingIsFrozen: jest.fn(async () => false),
  hasActiveDisputeForAppointment: jest.fn(async () => false),
  DISPUTE_FREEZE_REFUSAL: "frozen",
}));
