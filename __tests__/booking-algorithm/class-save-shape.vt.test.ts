/**
 * A save on a class that already holds confirmed sessions has two honest
 * shapes: at most the sessions still to place adds to them, and the whole
 * re-plan size re-plans. Any other count is refused, and the two shapes never
 * overlap while a replaceable session exists.
 */

import { describe, expect, it } from "vitest";
import "./setup.vt";

import { classSaveAdds } from "@/lib/booking/allocation/counts";
import { AllocationValidationError } from "@/utils/scheduling-engine/errors";

// One-hour sessions: two 30-minute atoms each.
const SLOTS_PER_CALL = 2;
const atoms = (sessions: number) => sessions * SLOTS_PER_CALL;
const shape = (args: {
  saved: number;
  plan: number;
  /** Delivered or imminent sessions a re-plan leaves in place. */
  kept?: number;
  picked: number | null;
}) =>
  classSaveAdds({
    savedSessions: args.saved,
    planAtoms: atoms(args.plan),
    replanAtoms: atoms(args.plan - (args.kept ?? 0)),
    slotsPerCall: SLOTS_PER_CALL,
    pickedAtoms: args.picked === null ? null : atoms(args.picked),
  });
const refusal = (args: Parameters<typeof shape>[0]): string => {
  try {
    shape(args);
  } catch (error) {
    if (error instanceof AllocationValidationError) return error.message;
    throw error;
  }
  throw new Error("expected a refusal");
};

describe("classSaveAdds", () => {
  it("the server's own picks always add", () => {
    expect(shape({ saved: 25, plan: 36, picked: null })).toBe(true);
    expect(shape({ saved: 36, plan: 36, picked: null })).toBe(true);
  });

  it.each([1, 5, 11])(
    "a pick of %i of the 11 still to place adds",
    (picked) => {
      expect(shape({ saved: 25, plan: 36, picked })).toBe(true);
    },
  );

  it("a pick of the whole plan re-plans", () => {
    expect(shape({ saved: 25, plan: 36, picked: 36 })).toBe(false);
  });

  it.each([12, 20, 35, 37])(
    "a pick of %i is neither, and says what would be",
    (picked) => {
      expect(refusal({ saved: 25, plan: 36, picked })).toBe(
        "This class has 25 of its 36 sessions scheduled. Pick up to 11 more to add to them, or pick all 36 to plan the class again.",
      );
    },
  );

  it("a whole class takes only the whole plan again", () => {
    expect(shape({ saved: 36, plan: 36, picked: 36 })).toBe(false);
    expect(refusal({ saved: 36, plan: 36, picked: 30 })).toBe(
      "All 36 sessions of this class are scheduled. To change them, pick all 36 to plan the class again.",
    );
  });

  it("with delivered sessions the re-plan is the sessions still to come", () => {
    // 4 delivered, 6 saved in all, 10 planned: 4 to add, 6 to re-plan.
    const running = { saved: 6, plan: 10, kept: 4 };
    expect(shape({ ...running, picked: 4 })).toBe(true);
    expect(shape({ ...running, picked: 6 })).toBe(false);
    expect(refusal({ ...running, picked: 10 })).toBe(
      "This class has 6 of its 10 sessions scheduled. Pick up to 4 more to add to them, or pick the 6 still to come to plan them again.",
    );
  });

  it("says so when every session is delivered or imminent and none can be planned again", () => {
    expect(refusal({ saved: 4, plan: 4, kept: 4, picked: 2 })).toBe(
      "All 4 sessions of this class are scheduled. The sessions delivered or starting within a day fill the plan, so none can be planned again.",
    );
  });

  it("says so when the plan was cut below the sessions the class holds", () => {
    // Six scheduled, the plan now takes four: a re-plan names the four.
    expect(refusal({ saved: 6, plan: 4, picked: 2 })).toBe(
      "This class has 6 sessions scheduled, more than the 4 its plan takes. To change them, pick all 4 to plan the class again.",
    );
    // Five of the six already delivered: nothing is left to plan.
    expect(refusal({ saved: 6, plan: 4, kept: 5, picked: 2 })).toBe(
      "This class has 6 sessions scheduled, more than the 4 its plan takes. The sessions delivered or starting within a day fill the plan, so none can be planned again.",
    );
  });

  it("when nothing saved can be replaced, the two shapes meet and the save adds", () => {
    expect(shape({ saved: 2, plan: 4, kept: 2, picked: 2 })).toBe(true);
  });
});
