/** Where a webinar or class stands, from its groups: on sale, a draft, or over. */
import { describe, expect, it } from "vitest";

import { offeringFacts, type OfferingGroup } from "@/lib/data/org-offerings";

const NOW = new Date("2027-01-12T10:00:00Z");
const PLAN = { maxParticipants: 20 };
const day = (n: number) => new Date(NOW.getTime() + n * 86_400_000);
const group = (
  status: string,
  days: number[],
  participants = 0,
  maxParticipants: number | null = null,
): OfferingGroup => ({
  status,
  maxParticipants,
  appointment: {
    occurrences: days.map((d) => ({ startsAt: day(d), endsAt: day(d + 0.05) })),
    _count: { participants },
  },
});

describe("offeringFacts", () => {
  it("names the soonest session to come and how full that group is", () => {
    expect(
      offeringFacts(
        [
          group("SCHEDULED", [10, 17], 3),
          group("SCHEDULED", [-5, 2, 9], 14, 15),
          group("COMPLETED", [-30], 12),
        ],
        PLAN,
        NOW,
      ),
    ).toEqual({
      state: "on-sale",
      groups: 2,
      nextAt: day(2).toISOString(),
      startsAt: day(-5).toISOString(),
      seatsTaken: 14,
      seats: 15,
      people: 17,
    });
  });

  it("is still on sale with no time set, and over once its last session has ended", () => {
    const untimed = { ...group("SCHEDULED", []), appointment: null };
    expect(offeringFacts([untimed], PLAN, NOW)).toMatchObject({
      state: "on-sale",
      nextAt: null,
    });
    expect(offeringFacts([group("SCHEDULED", [-1])], PLAN, NOW).state).toBe(
      "over",
    );
    expect(offeringFacts([group("CANCELLED", [3])], PLAN, NOW).state).toBe(
      "over",
    );
  });

  it("is a draft while nothing of it is published", () => {
    expect(offeringFacts([group("DRAFT", [])], PLAN, NOW).state).toBe("draft");
    expect(offeringFacts([], PLAN, NOW).state).toBe("draft");
  });
});
