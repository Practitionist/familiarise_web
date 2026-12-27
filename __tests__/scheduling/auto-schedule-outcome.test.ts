/**
 * @vitest-environment node
 */

/**
 * An auto-schedule the server accepted says what it did: every session placed,
 * some placed, or nothing placed and why. A run that changed nothing never
 * reads as "all sessions were placed" or "0 of N now have times".
 */

import { describe, expect, it } from "vitest";
import { autoScheduleOutcome } from "@/lib/scheduling/allocationMessages";

describe("autoScheduleOutcome", () => {
  it("a whole class says its sessions already have times", () => {
    expect(
      autoScheduleOutcome("class", {
        noChange: true,
        partial: false,
        placedSessions: 0,
        requiredSessions: 36,
        unplacedSessions: 0,
      }),
    ).toMatchObject({
      title: "Already scheduled",
      description: "All 36 sessions of this class already have times.",
    });
  });

  it("a class nothing more fits says how many have times and how many do not", () => {
    expect(
      autoScheduleOutcome("class", {
        noChange: true,
        partial: true,
        placedSessions: 0,
        requiredSessions: 36,
        unplacedSessions: 11,
      }),
    ).toMatchObject({
      title: "No more times fit",
      description:
        "25 of 36 sessions have times. No free time in your published hours fits the remaining 11 sessions. Open more availability or pick the times yourself.",
    });
  });

  it("a mentorship with nothing to place now does not claim a plan total", () => {
    expect(
      autoScheduleOutcome("mentorship", {
        noChange: true,
        partial: false,
        requiredSessions: 2,
        unplacedSessions: 0,
      }).description,
    ).toBe("Every session that can be scheduled now already has a time.");
    expect(
      autoScheduleOutcome("mentorship", {
        noChange: true,
        partial: true,
        requiredSessions: 4,
        unplacedSessions: 1,
      }).description,
    ).toBe(
      "No free time in your published hours fits the remaining 1 session. Open more availability or pick the times yourself.",
    );
  });

  it("a run that placed sessions keeps the placed and the partial wording", () => {
    expect(autoScheduleOutcome("class", {}).description).toBe(
      "The sessions were placed automatically. Open the booking to see their times.",
    );
    expect(
      autoScheduleOutcome("class", {
        partial: true,
        placedSessions: 26,
        requiredSessions: 36,
      }).description,
    ).toBe(
      "26 of 36 sessions now have times. No free time in your published hours fits the other 10 sessions. Open more availability or pick the times yourself.",
    );
  });

  it("a mentorship's partial run counts against the plan sold, not this week's batch", () => {
    const partial = {
      partial: true,
      placedSessions: 5,
      requiredSessions: 6,
      unplacedSessions: 1,
    };
    expect(autoScheduleOutcome("mentorship", partial, 12).description).toBe(
      "5 of 12 sessions now have times. No free time in your published hours fits the other 1 session you can schedule now. Open more availability or pick the times yourself.",
    );
  });
});
