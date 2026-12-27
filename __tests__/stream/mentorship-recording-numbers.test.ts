// @vitest-environment node
/** A mentorship's recordings carry the number its schedule shows: live sessions counted by date. */
import { expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/prisma", () => ({ __esModule: true, default: {} }));

import { buildScheduleModel } from "@/lib/appointments/session-schedule";
import {
  buildRecordingView,
  recordingViewerOf,
  type BookingRow,
  type SessionRow,
} from "@/lib/stream/recording-slots";
import { timelineRows } from "@/lib/stream/recording-timeline";

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-12-14T12:00:00Z");

/** The stored number, days ago it ran, and its status. */
const session = (
  ordinal: number,
  daysAgo: number,
  completionStatus = "COMPLETED",
) => {
  const startsAt = new Date(NOW.getTime() - daysAgo * DAY);
  const id = `occ-${ordinal}`;
  return {
    id,
    ordinal,
    startsAt,
    endsAt: new Date(startsAt.getTime() + 3_600_000),
    completionStatus,
    voidedAt: null,
    meeting: {
      recordingStartedAt: null,
      endedAt: null,
      extendedSeconds: 0,
      recordingConsents: [],
      recordings: [
        {
          id: `rec-${ordinal}`,
          title: `rec-${ordinal}`,
          status: "AVAILABLE",
          durationInMinutes: 30,
          recordedAt: startsAt,
          removedAt: null,
          removalReason: null,
        },
      ],
    },
  } as unknown as SessionRow;
};

// Session 2 was moved past 3, 4 was dropped, and its replacement took the next stored number.
const SESSIONS = [
  session(1, 20),
  session(2, 5),
  session(3, 10),
  session(4, 8, "CANCELLED"),
  session(9, 2),
];

const booking = (kind: "mentorship" | "class") =>
  ({
    id: "b1",
    appointmentType: kind.toUpperCase(),
    consultation: null,
    trial: null,
    webinar: null,
    mentorship:
      kind === "mentorship"
        ? {
            requestedById: "cp-l",
            schedulingPeriodStartsAt: null,
            mentorshipPlan: {
              title: "Coaching",
              expertProfileId: "host",
              mentorshipContents: [{ order: 2, title: "Systems" }],
            },
          }
        : null,
    class:
      kind === "class"
        ? {
            id: "class-1",
            schedulingPeriodStartsAt: null,
            sharedRecordingsFromId: null,
            classPlan: {
              id: "plan-1",
              title: "Class",
              lateJoinersGetPastRecordings: false,
              expertProfileId: "host",
              organizationId: null,
              collaborators: [],
              classContents: [],
            },
          }
        : null,
  }) as unknown as BookingRow;

const viewOf = (kind: "mentorship" | "class") => {
  const viewer = recordingViewerOf(
    booking(kind),
    { expertProfileId: "host", learnerProfileId: null },
    false,
  )!;
  return buildRecordingView(
    viewer,
    { sessions: SESSIONS, floor: null, sources: new Map(), labels: new Map() },
    NOW,
  );
};

it("numbers a mentorship's recordings as its schedule does, and keeps the stored number for links", () => {
  const { slots } = viewOf("mentorship");
  const schedule = buildScheduleModel(
    SESSIONS.filter((s) => s.completionStatus !== "CANCELLED").map((s) => ({
      key: s.id,
      startsAt: s.startsAt,
      endsAt: s.endsAt,
      ordinal: s.ordinal,
    })),
    "UTC",
  ).sessions;
  for (const { session: s, number } of schedule) {
    expect(slots.find((slot) => slot.ordinal === s.ordinal)?.number).toBe(
      number,
    );
  }
  expect(
    slots
      .filter((s) => s.number !== null)
      .sort((a, b) => a.number! - b.number!)
      .map((s) => [s.ordinal, s.title]),
  ).toEqual([
    [1, "Session 1"],
    [3, "Systems"],
    [2, "Session 3"],
    [9, "Session 4"],
  ]);
});

it("names a recorded session the schedule no longer lists without a number", () => {
  const view = viewOf("mentorship");
  expect(view.slots.find((s) => s.ordinal === 4)).toMatchObject({
    number: null,
    title: "Earlier session",
  });
  expect(
    timelineRows(view).find((row) => row.slotOrdinal === 4)?.slotNumber,
  ).toBeNull();
});

it("lists a mentorship's recordings in date order, as its schedule does", () => {
  expect(timelineRows(viewOf("mentorship")).map((r) => r.slotNumber)).toEqual([
    1,
    2,
    null,
    3,
    4,
  ]);
});

it("shows a class's stored numbers", () => {
  for (const slot of viewOf("class").slots) {
    expect(slot.number).toBe(slot.ordinal);
  }
});
