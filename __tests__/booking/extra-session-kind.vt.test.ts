// @vitest-environment node
/**
 * An extra session is a free session its host adds to a sold class or mentorship. It is a booking of its own,
 * linked to the sold one, so each reader that finds sessions without going through a kind has to know it.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ __esModule: true, default: {} }));

import type { PrismaLike } from "@/lib/prisma";
import {
  currentSessionHostUserIds,
  sessionHostUserIds,
  type SessionHostsRow,
} from "@/lib/booking/session-hosts";
import {
  extraSessionVerdict,
  SOLD_SESSIONS_HELD_WHERE,
} from "@/lib/booking/extra-sessions";
import { extractOverlapTitleAndParticipant } from "@/lib/booking/overlap-meta";
import { overlapsIncident } from "@/lib/booking/platform-incidents";
import { oneToOneAppointmentOf } from "@/lib/compliance/erasure/one-to-one-bookings";
import { bookingTitleOf } from "@/lib/data/booking-title";
import { sessionRetentionDeadline } from "@/lib/stream/recording-retention";
import {
  buildCohostCommitmentFilter,
  buildOccupiedAppointmentFilter,
} from "@/utils/scheduling-engine/occupancyPolicy";
import { matchesWhere, type Row } from "../fixtures/mem-db.vt";

const DAY = 86_400_000;
const START = new Date("2027-01-06T04:30:00.000Z");
const END = new Date("2027-01-06T05:30:00.000Z");
const NO_KIND = {
  consultation: null,
  mentorship: null,
  webinar: null,
  class: null,
  trial: null,
};
const CLASS_PLAN = {
  expertProfileId: "expert-1",
  expertProfile: { userId: "host-1" },
  collaborators: [
    {
      expertProfileId: "expert-2",
      status: "ACCEPTED",
      acceptedAt: new Date("2026-12-01T00:00:00.000Z"),
      endedAt: null,
      expertProfile: { userId: "cohost-1", deletedAt: null },
    },
  ],
};
const MENTORSHIP_PLAN = {
  expertProfileId: "expert-1",
  expertProfile: { userId: "host-1" },
};
const session = (over: Row = {}): Row => ({
  isTentative: false,
  deletedAt: null,
  hostCancelledAt: null,
  completionStatus: "SCHEDULED",
  ...over,
});
/** An extra on a class whose own sessions are over: it may still run up to 14 days later. */
const extraOfClass = (occurrences: Row[] = [session()]): Row => ({
  ...NO_KIND,
  appointmentType: "EXTRA_SESSION",
  extraOf: {
    ...NO_KIND,
    class: { status: "COMPLETED", classPlan: CLASS_PLAN },
  },
  occurrences,
});
const extraOfMentorship = (): Row => ({
  ...extraOfClass(),
  extraOf: {
    ...NO_KIND,
    mentorship: { status: "APPROVED", mentorshipPlan: MENTORSHIP_PLAN },
  },
});
const holds = (row: Row, expertProfileId?: string) =>
  buildOccupiedAppointmentFilter(expertProfileId).some((where) =>
    matchesWhere(row, where),
  );

describe("the host side of an extra session", () => {
  it("is the class's expert and its co-hosts", () => {
    const row = extraOfClass() as unknown as SessionHostsRow;
    expect(sessionHostUserIds(row, { startsAt: START, endsAt: END })).toEqual([
      "host-1",
      "cohost-1",
    ]);
    expect(currentSessionHostUserIds(row)).toEqual(["host-1", "cohost-1"]);
  });

  it("is the mentorship's expert", () => {
    expect(
      currentSessionHostUserIds(
        extraOfMentorship() as unknown as SessionHostsRow,
      ),
    ).toEqual(["host-1"]);
  });
});

describe("the time an extra session takes", () => {
  it("is busy for everybody, whatever its class has become", () => {
    expect(holds(extraOfClass())).toBe(true);
    expect(holds(extraOfMentorship())).toBe(true);
  });

  it("is busy for its own expert and for no other", () => {
    expect(holds(extraOfClass(), "expert-1")).toBe(true);
    expect(holds(extraOfMentorship(), "expert-1")).toBe(true);
    expect(holds(extraOfClass(), "expert-9")).toBe(false);
    expect(holds(extraOfMentorship(), "expert-9")).toBe(false);
  });

  it("is busy for an accepted co-host of the class", () => {
    const commits = (id: string) =>
      buildCohostCommitmentFilter(id).some((where) =>
        matchesWhere(extraOfClass(), where),
      );
    expect(commits("expert-2")).toBe(true);
    expect(commits("expert-9")).toBe(false);
  });

  it("is free again once the extra is cancelled", () => {
    expect(
      holds(extraOfClass([session({ completionStatus: "CANCELLED" })])),
    ).toBe(false);
  });
});

describe("how an extra session closes", () => {
  it.each([
    ["somebody came", [{ userId: "learner-1" }], false, "HELD"],
    ["nobody came", [], false, "NOBODY_JOINED"],
    ["the call record could not be read", [], true, "INCONCLUSIVE"],
  ])(
    "is completed with nothing owed when %s",
    (_label, present, unreadable, outcome) => {
      expect(extraSessionVerdict(present, unreadable)).toEqual({
        completionStatus: "COMPLETED",
        outcome,
        hostAttributed: false,
        deliveredMinutes: null,
        lostMinutes: null,
      });
    },
  );
});

describe("how long the recording of an extra session is kept", () => {
  const deadline = (extraOf: Row, now: Date) =>
    sessionRetentionDeadline(
      { mentorship: { findUnique: async () => null } } as unknown as PrismaLike,
      {
        startsAt: START,
        meetingEndedAt: END,
        occurrence: {
          endsAt: END,
          appointment: {
            consultationId: null,
            webinarId: null,
            classId: null,
            mentorship: null,
            trial: null,
            occurrences: [{ endsAt: END }],
            extraOf,
          },
        } as never,
        organizationId: null,
        orgRetentionDays: null,
      },
      now,
    );
  const classEnding = (endsAt: Date) => ({
    classId: "class-1",
    mentorship: null,
    occurrences: [{ endsAt }],
  });

  it("is as long as the class still runs, then the class's own period", async () => {
    const lastSession = new Date(END.getTime() + 20 * DAY);
    const running = new Date(END.getTime() + DAY);
    const own = await deadline(
      classEnding(lastSession),
      new Date(lastSession.getTime() + DAY),
    );
    expect(await deadline(classEnding(lastSession), running)).toBeNull();
    expect(own!.getTime()).toBeGreaterThan(lastSession.getTime());
  });

  it("counts from the extra itself when it ran after the class's last session", async () => {
    const after = new Date(END.getTime() + DAY);
    const early = await deadline(
      classEnding(new Date(END.getTime() - 14 * DAY)),
      after,
    );
    const same = await deadline(classEnding(END), after);
    expect(early).toEqual(same);
  });
});

describe("what an extra session never counts for", () => {
  const ran = (appointmentType: string) => ({
    completionStatus: "COMPLETED",
    deletedAt: null,
    appointment: { appointmentType },
  });

  it("is the public number of sessions held", () => {
    expect(matchesWhere(ran("EXTRA_SESSION"), SOLD_SESSIONS_HELD_WHERE)).toBe(
      false,
    );
    expect(matchesWhere(ran("CLASS"), SOLD_SESSIONS_HELD_WHERE)).toBe(true);
  });

  it("is counted without naming the new kind or column, which a preview's database lacks", () => {
    expect(JSON.stringify(SOLD_SESSIONS_HELD_WHERE)).not.toMatch(/extra/i);
  });

  it("is a platform incident's list of sessions to make good", () => {
    const lost = (extraOfAppointmentId: string | null) => ({
      ...session(),
      startsAt: START,
      endsAt: END,
      appointment: { extraOfAppointmentId },
    });
    const where = overlapsIncident({ id: "i", startsAt: START, endsAt: END });
    expect(matchesWhere(lost("class-booking"), where)).toBe(false);
    expect(matchesWhere(lost(null), where)).toBe(true);
  });
});

describe("erasing one side of a mentorship", () => {
  const erased = (row: Row) =>
    matchesWhere(row, oneToOneAppointmentOf({ id: "learner-1" }));
  const seat = { status: "CONFIRMED", user: { id: "learner-1" } };

  it("takes the recordings of its extra sessions, and leaves a class's", () => {
    const parent = (appointmentType: string) => ({
      ...extraOfClass(),
      extraOf: { ...NO_KIND, appointmentType, participants: [seat] },
    });
    expect(erased(parent("MENTORSHIP"))).toBe(true);
    expect(erased(parent("CLASS"))).toBe(false);
  });
});

describe("the name of an extra session", () => {
  it("is words, never the stored kind, where it blocks a time on the calendar", () => {
    expect(
      extractOverlapTitleAndParticipant({
        id: "x",
        appointmentType: "EXTRA_SESSION",
        occurrences: [],
      }),
    ).toEqual({ title: "Extra session" });
  });

  it("is its class's title, and says what it was once that is gone", () => {
    const row = { id: "x", ...NO_KIND, appointmentType: "EXTRA_SESSION" };
    const extraOf = {
      mentorship: null,
      class: { classPlan: { title: "Algebra" } },
    };
    expect(bookingTitleOf({ ...row, extraOf } as never)).toBe("Algebra");
    expect(bookingTitleOf({ ...row, extraOf: null } as never)).toBe(
      "Extra session (record removed)",
    );
  });
});
