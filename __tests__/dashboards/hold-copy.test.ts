import { describe, expect, it } from "vitest";
import {
  AWAITING_ORG_LABEL,
  newExpertHoldCopy,
} from "@/lib/dashboard/hold-copy";
import { PAYOUT_CONSTANTS } from "@/lib/payments/payouts/constants";

describe("hold copy", () => {
  it("states the new-expert hold from the payout constants", () => {
    const copy = newExpertHoldCopy();
    expect(copy).toContain(
      `${PAYOUT_CONSTANTS.NEW_EXPERT_EXTRA_HOLD_DAYS} extra days`,
    );
    expect(copy).toContain(`${PAYOUT_CONSTANTS.NEW_EXPERT_TENURE_DAYS} days`);
    expect(copy).toContain(
      `₹${(PAYOUT_CONSTANTS.NEW_EXPERT_LIFETIME_SHARE_PAISE / 100).toLocaleString("en-IN")}`,
    );
    expect(copy).toContain("₹10,000");
    // The extra days end only once both the 30 days have passed and ₹10,000 is earned.
    expect(copy).toBe(
      "New experts have 3 extra days added to each hold, until 30 days have passed since your first paid booking and you have earned ₹10,000.",
    );
  });

  it("names the trust-parked tile in plain words", () => {
    expect(AWAITING_ORG_LABEL).toBe("Awaiting organisation verification");
  });
});
