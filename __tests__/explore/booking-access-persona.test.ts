/**
 * @jest-environment node
 */

/**
 * Personas compose: an expert may book another expert's plan. Booking is
 * hidden only for back-office accounts and for the plan's own expert.
 */

import { bookingBlockFor } from "@/app/explore/experts/[consultantId]/components/booking-access";

describe("bookingBlockFor", () => {
  it.each([
    [{ role: "CONSULTANT", consultantProfileId: "cp-other" }, null],
    [{ role: "LEARNER", consultantProfileId: null }, null],
    [{ role: "CONSULTANT", consultantProfileId: "cp-1" }, "own-plan"],
    [{ role: "STAFF", consultantProfileId: null }, "backoffice"],
    [{ role: "ADMIN", consultantProfileId: null }, "backoffice"],
    [null, null],
  ])("viewer %j on cp-1's plans → %s", (viewer, block) => {
    expect(bookingBlockFor(viewer, "cp-1")).toBe(block);
  });
});
