/**
 * @vitest-environment node
 */

// The "Record the amount taken" control on a day-7 refund row sends what the
// operator typed; the door's zod schema is what it must pass.
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  recordDeductionBody,
  recordDeductionShape,
} from "@/lib/backoffice/dispute-deduction";
import { opsReasonSchema } from "@/lib/backoffice/ops-reason";

const doorSchema = z
  .object(recordDeductionShape)
  .extend({ reason: opsReasonSchema });

describe("what the Record the amount taken control sends", () => {
  it("₹3,000 with the dashboard's words passes the door as 300,000 paise", () => {
    const body = recordDeductionBody({
      rupees: "3000",
      evidence: "Razorpay dashboard, dispute page: amount deducted ₹3,000",
      reason: "Figure missing from the gateway's events",
    });

    expect(body).toEqual({
      deductedAmountPaise: 300_000,
      evidence: "Razorpay dashboard, dispute page: amount deducted ₹3,000",
      reason: "Figure missing from the gateway's events",
    });
    expect(doorSchema.safeParse(body).success).toBe(true);
  });

  it.each([
    ["an amount with a separator", "3,000", "Razorpay dashboard shows ₹3,000"],
    ["no evidence", "3000", "short"],
  ])("refuses %s before sending", (_label, rupees, evidence) => {
    expect(
      recordDeductionBody({ rupees, evidence, reason: "Figure missing" }),
    ).toHaveProperty("error");
  });

  it("the door refuses a body with no evidence", () => {
    expect(
      doorSchema.safeParse({
        deductedAmountPaise: 300_000,
        reason: "Figure missing",
      }).success,
    ).toBe(false);
  });
});
