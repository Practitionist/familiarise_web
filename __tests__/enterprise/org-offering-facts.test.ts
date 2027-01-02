/** Where a webinar or class stands, from its groups: on sale, closed, waiting for times, a draft, or over. */
import { describe, expect, it } from "vitest";

import {
  classFacts,
  webinarFacts,
  type OfferingGroup,
  type OfferingSession,
} from "@/lib/data/org-offerings";

const NOW = new Date("2027-01-12T10:00:00Z");
const PLAN = { maxParticipants: 20 };
const day = (n: number) => new Date(NOW.getTime() + n * 86_400_000);

const session = (
  at: number,
  ordinal: number,
  more: Partial<OfferingSession> = {},
): OfferingSession => ({
  ordinal,
  startsAt: day(at),
  endsAt: day(at + 0.05),
  isTentative: false,
  completionStatus: "SCHEDULED",
  hostCancelledAt: null,
  voidedAt: null,
  seatsSettledAt: null,
  outcome: null,
  outcomeConfirmedAt: null,
  ...more,
});
const group = (
  status: string,
  days: number[],
  participants = 0,
  maxParticipants: number | null = null,
): OfferingGroup => ({
  status,
  maxParticipants,
  appointment: {
    occurrences: days.map((d, i) => session(d, i + 1)),
    _count: { participants },
  },
});
const webinar = (...groups: OfferingGroup[]) => webinarFacts(groups, PLAN, NOW);

describe("a webinar", () => {
  it("names the soonest session to come and how full that group is", () => {
    expect(
      webinar(
        group("SCHEDULED", [10], 3),
        group("SCHEDULED", [2], 14, 15),
        group("COMPLETED", [-30], 12),
      ),
    ).toEqual({
      state: "on-sale",
      groups: 2,
      nextAt: day(2).toISOString(),
      startsAt: day(2).toISOString(),
      seatsTaken: 14,
      seats: 15,
      people: 17,
    });
  });

  it("stops selling when its session starts, and is over only once it ends", () => {
    expect(webinar(group("SCHEDULED", [0.001])).state).toBe("on-sale");
    const running = webinar(group("SCHEDULED", [-0.02], 9));
    expect(running).toMatchObject({ state: "closed", groups: 1, people: 9 });
    expect(webinar(group("SCHEDULED", [-1])).state).toBe("over");
    expect(webinar(group("CANCELLED", [3])).state).toBe("over");
  });

  it("counts the places of the group people can still join", () => {
    expect(
      webinar(group("SCHEDULED", [-0.02], 20), group("SCHEDULED", [7], 4)),
    ).toMatchObject({ state: "on-sale", seatsTaken: 4, people: 24 });
  });

  it("can’t be bought before it has a time", () => {
    const untimed = { ...group("SCHEDULED", []), appointment: null };
    expect(webinar(untimed)).toMatchObject({ state: "untimed", nextAt: null });
  });

  it("is a draft while nothing of it is published", () => {
    expect(webinar(group("DRAFT", [])).state).toBe("draft");
    expect(webinar().state).toBe("draft");
  });
});

describe("a class", () => {
  const cls = (
    g: OfferingGroup,
    {
      lateJoinUntilSession = null as number | null,
      schedulingPeriodEndsAt = day(60) as Date | null,
    } = {},
  ) =>
    classFacts(
      [{ ...g, schedulingPeriodEndsAt }],
      {
        ...PLAN,
        pricePaise: 400_000,
        totalSessions: 4,
        lateJoinUntilSession,
      },
      NOW,
    );
  const running = group("SCHEDULED", [-5, 2, 9, 16], 11);

  it("closes once its last day to join has gone, while its sessions go on", () => {
    expect(cls(group("SCHEDULED", [2, 9, 16, 23])).state).toBe("on-sale");
    expect(cls(running, { lateJoinUntilSession: 2 }).state).toBe("on-sale");
    expect(cls(running)).toMatchObject({
      state: "closed",
      nextAt: day(2).toISOString(),
      seatsTaken: 11,
      people: 11,
    });
  });

  it("isn’t on sale until every session has a time", () => {
    expect(cls(group("SCHEDULED", [2, 9])).state).toBe("untimed");
    expect(cls(group("SCHEDULED", [])).state).toBe("untimed");
  });

  it("isn’t finished between batches of sessions", () => {
    const placed = group("SCHEDULED", [-9, -2], 6);
    expect(cls(placed)).toMatchObject({ state: "untimed", people: 6 });
    // Its period is over, so nothing more is placed.
    expect(cls(placed, { schedulingPeriodEndsAt: day(-1) }).state).toBe("over");
    expect(cls(group("SCHEDULED", [-20, -15, -10, -2])).state).toBe("over");
  });

  it("is finished by what its learners bought, not by the plan’s count now", () => {
    const sold = (days: number[], sessions: number) => {
      const g = group("SCHEDULED", days, 1);
      if (g.appointment) {
        g.appointment.participants = [
          {
            sessionsSold: Array.from({ length: sessions }, (_, i) => i + 1),
          },
        ];
      }
      return cls(g);
    };
    expect(sold([-20, -15, -10, -2], 8).state).not.toBe("over");
    expect(sold([-9, -2], 2).state).toBe("over");
  });

  it("isn’t finished while a cancelled session is still owed", () => {
    const owed = group("SCHEDULED", [-20, -15, -10]);
    owed.appointment?.occurrences.push(
      session(-2, 4, {
        completionStatus: "CANCELLED",
        hostCancelledAt: day(-3),
      }),
    );
    expect(cls(owed).state).toBe("closed");
  });
});
