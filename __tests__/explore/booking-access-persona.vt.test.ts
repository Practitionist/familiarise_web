/**
 * @vitest-environment node
 */

/**
 * Personas compose: an expert may book another expert's plan. Booking is
 * hidden only for back-office accounts and for the plan's own expert.
 */

import { describe, expect, it, vi } from "vitest";
import {
  bookingBlockFor,
  readTrialEligibility,
} from "@/app/explore/experts/[consultantId]/components/booking-access";

describe("bookingBlockFor", () => {
  it.each([
    [{ role: "CONSULTANT", expertProfileId: "cp-other" }, null],
    [{ role: "LEARNER", expertProfileId: null }, null],
    [{ role: "CONSULTANT", expertProfileId: "cp-1" }, "own-plan"],
    [{ role: "STAFF", expertProfileId: null }, "backoffice"],
    [{ role: "ADMIN", expertProfileId: null }, "backoffice"],
    [null, null],
  ])("viewer %j on cp-1's plans → %s", (viewer, block) => {
    expect(bookingBlockFor(viewer, "cp-1")).toBe(block);
  });
});

describe("readTrialEligibility", () => {
  const query = {
    userId: "u1",
    expertProfileId: "cp-1",
    mentorshipPlanId: "mp-1",
  };
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status });

  it("lets an expert with no learner profile yet book a trial", async () => {
    const fetchFn = vi.fn(async () =>
      json(404, { error: "Consultee profile not found" }),
    );
    await expect(readTrialEligibility(fetchFn, query)).resolves.toEqual({
      isEligible: true,
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("reads the trial check for a learner, and refuses on a failed profile read", async () => {
    const learner = vi
      .fn()
      .mockResolvedValueOnce(json(200, { data: { id: "ce-1" } }))
      .mockResolvedValueOnce(
        json(200, {
          data: { isEligible: false, reason: "Trial already used" },
        }),
      );
    await expect(readTrialEligibility(learner, query)).resolves.toEqual({
      isEligible: false,
      reason: "Trial already used",
    });
    const broken = vi.fn(async () => json(500, {}));
    await expect(readTrialEligibility(broken, query)).resolves.toEqual({
      isEligible: false,
      reason: "Could not verify profile",
    });
  });
});
