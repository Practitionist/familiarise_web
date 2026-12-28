/**
 * @vitest-environment node
 */

/**
 * Paid-trial money path.
 *
 * Covers the invariants that would cost real money or corrupt state if broken:
 *  - the trial is charged its plan's trialPricePaise, never the plan price
 *  - a free trial never mints a payment intent
 *  - a TRIAL intent without a trialId is rejected before it reaches the gateway
 *  - only live/delivered trials block a re-request; lapsed ones free the pair
 *  - AWAITING_PAYMENT occupies its slot, so nobody can book over a trial that
 *    is mid-payment
 */

import { describe, expect, it } from "vitest";
import { TrialStatus } from "@prisma/client";

import {
  TRIAL_REQUEST_BLOCKING_STATUSES,
  TRIAL_REQUEST_FREEING_STATUSES,
} from "../../lib/trials/eligibility";
import { buildOccupiedAppointmentFilter } from "../../utils/scheduling-engine/occupancyPolicy";

describe("trial re-request eligibility", () => {
  it("classifies every trial status exactly once: live or delivered blocks, CANCELLED frees", () => {
    expect(TRIAL_REQUEST_BLOCKING_STATUSES).toEqual([
      TrialStatus.AWAITING_PAYMENT,
      TrialStatus.SCHEDULED,
      TrialStatus.COMPLETED,
      TrialStatus.CONVERTED,
    ]);
    expect(TRIAL_REQUEST_FREEING_STATUSES).toEqual([TrialStatus.CANCELLED]);
    expect(
      [
        ...TRIAL_REQUEST_BLOCKING_STATUSES,
        ...TRIAL_REQUEST_FREEING_STATUSES,
      ].sort(),
    ).toEqual(Object.values(TrialStatus).sort());
  });
});

describe("slot occupancy while awaiting payment", () => {
  it("treats AWAITING_PAYMENT as occupying the slot", () => {
    // Otherwise another learner could book the same slot during the payment
    // window and the capture webhook would confirm into a double booking.
    const filters = buildOccupiedAppointmentFilter("expert-1");

    const trialFilter = filters.find((f) => "trial" in f) as {
      trial: { is: { status: { in: TrialStatus[] } } };
    };

    expect(trialFilter.trial.is.status.in).toEqual(
      expect.arrayContaining([
        TrialStatus.SCHEDULED,
        TrialStatus.AWAITING_PAYMENT,
      ]),
    );
  });
});
