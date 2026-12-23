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
import { extraSessionVerdict } from "@/lib/booking/extra-sessions";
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
