/**
 * @vitest-environment node
 */

/**
 * One facts row for a 1:1 plan, shared by the expert profile and the plan
 * pages, and the booking panel's one line of key facts.
 */

import { describe, expect, it } from "vitest";

import {
  consultationFacts,
  consultationKeyFacts,
  hoursLong,
  hoursShort,
  mentorshipFacts,
  mentorshipKeyFacts,
} from "@/lib/explore/plan-facts";

describe("hours", () => {
  it.each([
    [0.5, "30 min", "30 minutes"],
    [1, "1 h", "1 hour"],
    [1.5, "1.5 h", "1.5 hours"],
    [2, "2 h", "2 hours"],
  ])("%s hours read %s and %s", (hours, short, long) => {
    expect(hoursShort(hours)).toBe(short);
    expect(hoursLong(hours)).toBe(long);
  });
});

describe("consultationFacts", () => {
  it("is Duration · Format · Level · Language", () => {
    expect(
      consultationFacts({
        durationInHours: 1,
        level: "INTERMEDIATE",
        language: "English",
      }),
    ).toEqual([
      { label: "Duration", value: "1 hour" },
      { label: "Format", value: "1:1 video call" },
      { label: "Level", value: "Intermediate" },
      { label: "Language", value: "English" },
    ]);
  });

  it("reads a missing level as All levels and drops an empty language", () => {
    expect(
      consultationFacts({ durationInHours: 2, level: null, language: " " }),
    ).toEqual([
      { label: "Duration", value: "2 hours" },
      { label: "Format", value: "1:1 video call" },
      { label: "Level", value: "All levels" },
    ]);
  });
});

describe("mentorshipFacts", () => {
  it("is Length · Sessions · Cadence · Support · Level · Language", () => {
    expect(
      mentorshipFacts({
        durationInMonths: 1,
        totalSessions: 4,
        sessionsPerWeek: 1,
        sessionDurationInHours: 1,
        emailSupport: "PRIORITY",
        level: "BEGINNER",
        language: "German",
      }),
    ).toEqual([
      { label: "Length", value: "1 month" },
      { label: "Sessions", value: "4 · 4 h total" },
      { label: "Cadence", value: "1 session a week · 1 h each" },
      { label: "Support", value: "Priority email support" },
      { label: "Level", value: "Beginner" },
      { label: "Language", value: "German" },
    ]);
  });

  it("names a weeks plan in weeks", () => {
    const [length, , cadence] = mentorshipFacts({
      durationInMonths: 3,
      durationInWeeks: 12,
      totalSessions: 24,
      sessionsPerWeek: 2,
      sessionDurationInHours: 0.5,
    });
    expect(length).toEqual({ label: "Length", value: "12 weeks" });
    expect(cadence).toEqual({
      label: "Cadence",
      value: "2 sessions a week · 30 min each",
    });
  });
});

describe("the booking panel's key facts", () => {
  it("reads a consultation as its length and format", () => {
    expect(consultationKeyFacts({ durationInHours: 1 })).toBe(
      "1 h · 1:1 video call",
    );
  });

  it("reads a mentorship as sessions, cadence and session length", () => {
    expect(
      mentorshipKeyFacts({
        totalSessions: 4,
        sessionsPerWeek: 1,
        sessionDurationInHours: 1,
      }),
    ).toBe("4 sessions · 1 a week · 1 h each");
    expect(
      mentorshipKeyFacts({
        totalSessions: 1,
        sessionsPerWeek: 1,
        sessionDurationInHours: 2,
      }),
    ).toBe("1 session · 1 a week · 2 h each");
  });
});
