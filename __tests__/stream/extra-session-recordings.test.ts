/**
 * @vitest-environment node
 */

/**
 * The recording of a class's extra session follows the class: its recording
 * setting, its hosts, its seats and payments, and its late-joiner setting as it
 * stands at each view. An extra's number never fills a sold session's slot.
 */
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";

vi.mock("@/lib/stream/recording-retention", () => ({
  recordingRetentionLabels: vi.fn(async () => new Map()),
}));
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    appointment: { findMany: vi.fn(), findFirst: vi.fn() },
    appointmentOccurrence: { findMany: vi.fn(async () => []) },
    appointmentParticipant: { findMany: vi.fn() },
    payment: { findMany: vi.fn(async () => []) },
    class: { findUnique: vi.fn() },
    user: { findUnique: vi.fn(), findMany: vi.fn(async () => []) },
  },
}));

import { withParentPlan } from "@/lib/booking/extra-sessions";
import prisma from "@/lib/prisma";
import {
  loadRecordingViews,
  pickCatchUpSources,
  viewerPlaybackAccess,
  type RunRow,
} from "@/lib/stream/recording-slots";
import {
  generateRecordingTitle,
  getEventAttendeeIds,
  isRecordingEnabledForAppointment,
} from "@/lib/stream/recording-utils";

const m = prisma as unknown as Record<string, Record<string, Mock>>;
const NOW = new Date("2026-12-24T12:00:00.000Z");
const RAN = new Date("2026-12-20T10:00:00.000Z");
const BEFORE = new Date("2026-12-01T00:00:00.000Z");
const AFTER = new Date("2026-12-22T00:00:00.000Z");

const theClass = (lateJoinersGetPastRecordings = true) => ({
  id: "class-1",
  schedulingPeriodStartsAt: BEFORE,
  sharedRecordingsFromId: "class-9",
  classPlan: {
    id: "plan-1",
    title: "Spanish B1",
    lateJoinersGetPastRecordings,
    expertProfileId: "host-profile",
    organizationId: null,
    collaborators: [],
    classContents: [{ order: 1, title: "Greetings" }],
  },
});
const recorded = (id: string) => ({
  recordingStartedAt: RAN,
  endedAt: RAN,
  extendedSeconds: 0,
  recordingConsents: [],
  recordings: [
    {
      id,
      title: id,
      status: "AVAILABLE",
      durationInMinutes: 60,
      recordedAt: RAN,
      removedAt: null,
      removalReason: null,
    },
  ],
});
const seatOf = (
  joined: Date,
  over: { admitted?: number; refunded?: boolean } = {},
) => ({
  _count: { participants: over.admitted ?? 1, statusHistory: 0 },
  participants: [
    {
      status: (over.admitted ?? 1) ? "CONFIRMED" : "CANCELLED",
      paymentId: "pay-1",
      createdAt: joined,
      holdStartedAt: joined,
      payment: { createdAt: joined },
    },
  ],
  payments: [
    {
      id: "pay-1",
      description: null,
      amountPaise: 400_000,
      paymentIntent: "pay_card",
      refunds: over.refunded
        ? [{ amountPaise: 400_000, status: "SUCCEEDED", metadata: null }]
        : [],
    },
  ],
});
const NO_SEAT = {
  _count: { participants: 0, statusHistory: 0 },
  participants: [],
  payments: [],
};
/** Extra 1 of the class as the loader reads it: a copy of the seat on itself, the seat that counts on the class. */
const extra = (
  seat: object,
  late = true,
  meeting: unknown = recorded("r-1"),
) => ({
  id: "extra-1",
  appointmentType: "EXTRA_SESSION",
  ...seatOf(BEFORE),
  payments: [],
  occurrences: [
    {
      id: "extra-session",
      ordinal: 1,
      startsAt: RAN,
      endsAt: new Date(RAN.getTime() + 3_600_000),
      completionStatus: "COMPLETED",
      voidedAt: null,
      expertProfileId: "host-profile",
      meeting,
    },
  ],
  extraOf: {
    id: "class-apt",
    mentorship: null,
    class: theClass(late),
    ...seat,
  },
});

const viewer = (expertProfileId: string | null) =>
  m.user.findUnique.mockResolvedValue({
    expertProfile: expertProfileId ? { id: expertProfileId } : null,
    learnerProfile: { id: "learner-profile" },
  });
async function viewOf(row: object) {
  m.appointment.findMany.mockResolvedValue([row]);
  const views = await loadRecordingViews(
    ["extra-1"],
    "user-1",
    NOW,
    new Set(["EXTRA_SESSION"]),
  );
  return views.get("extra-1")?.view ?? null;
}

beforeEach(() => {
  vi.clearAllMocks();
  m.appointmentOccurrence.findMany.mockResolvedValue([]);
  viewer(null);
});

describe("whether an extra is recorded", () => {
  const appointment = (recordingEnabled: boolean) =>
    withParentPlan({
      class: null,
      mentorship: null,
      extraOf: {
        class: {
          classPlan: { expertProfileId: "host-profile", recordingEnabled },
        },
        mentorship: null,
      },
    } as never);

  it("is the class's own setting", () => {
    expect(isRecordingEnabledForAppointment(appointment(true))).toBe(true);
    expect(isRecordingEnabledForAppointment(appointment(false))).toBe(false);
  });
});

describe("who sees an extra's recording", () => {
  it("is a learner seated on the class, as Extra 1 of that class", async () => {
    const view = await viewOf(extra(seatOf(BEFORE)));
    expect(view).toMatchObject({
      viewerRole: "learner",
      title: "Spanish B1",
      audience: "batch",
      instanceId: null,
      pageAppointmentId: "class-apt",
      slots: [
        {
          title: "Extra 1",
          state: "recorded",
          parts: [{ recordingId: "r-1" }],
        },
      ],
    });
  });

  it("is the class's host", async () => {
    viewer("host-profile");
    const view = await viewOf(extra(NO_SEAT));
    expect(view).toMatchObject({
      viewerRole: "host",
      slots: [{ state: "recorded" }],
    });
  });

  it("follows the class for a learner who left: kept while part of what they paid is, gone once all of it is back", async () => {
    await expect(
      viewOf(extra(seatOf(BEFORE, { admitted: 0 }))),
    ).resolves.toMatchObject({ slots: [{ state: "recorded" }] });
    for (const admitted of [0, 1]) {
      await expect(
        viewOf(extra(seatOf(BEFORE, { admitted, refunded: true }))),
      ).resolves.toBeNull();
    }
  });

  it("is not somebody with a copy on the extra and no seat on the class", async () => {
    await expect(viewOf(extra(NO_SEAT))).resolves.toBeNull();
  });

  it("is a later joiner only while the class's setting is on, read at each view", async () => {
    const late = seatOf(AFTER);
    await expect(viewOf(extra(late, false))).resolves.toMatchObject({
      slots: [{ state: "before_you_joined", parts: [] }],
    });
    await expect(viewOf(extra(late, true))).resolves.toMatchObject({
      slots: [{ state: "recorded" }],
    });
    m.appointment.findMany.mockResolvedValue([extra(late, false)]);
    m.appointment.findFirst.mockResolvedValue(extra(late, false));
    await expect(
      viewerPlaybackAccess("user-1", {
        id: "r-1",
        appointmentId: "extra-1",
        ordinal: 1,
        expired: false,
      }),
    ).resolves.toEqual({ allowed: false, code: "LATE_JOIN_HIDDEN" });
  });
});

describe("Extra 1 and Session 1 share a number and nothing else", () => {
  it("fills a missed extra from no other batch", async () => {
    const view = await viewOf(extra(seatOf(BEFORE), true, null));
    expect(view?.slots).toMatchObject([{ state: "not_recorded", parts: [] }]);
    expect(m.appointmentOccurrence.findMany).not.toHaveBeenCalled();
  });

  it("never fills another batch's Session 1", () => {
    const plan = {
      kind: "CLASS" as const,
      planId: "plan-1",
      sharesAcrossRuns: true,
      lateJoinersGetPastRecordings: true,
      sharedFromId: null,
    };
    const row = {
      ...extra(NO_SEAT).occurrences[0],
      appointmentId: "extra-1",
      appointment: { webinar: null, class: null, occurrences: [] },
    } as unknown as RunRow;
    expect(pickCatchUpSources(plan, "class-apt-2", [1], [row]).size).toBe(0);
  });

  it("isn't played by a learner of another batch", async () => {
    m.appointment.findMany.mockResolvedValue([]);
    m.appointment.findFirst.mockResolvedValue(extra(NO_SEAT));
    await expect(
      viewerPlaybackAccess("user-2", {
        id: "r-1",
        appointmentId: "extra-1",
        ordinal: 1,
        expired: false,
      }),
    ).resolves.toEqual({ allowed: false, code: "FORBIDDEN" });
    // The class's other batches are never searched for an extra's recording.
    expect(m.appointment.findMany).toHaveBeenCalledTimes(2);
  });
});

describe("who is told that it is ready", () => {
  const appointment = {
    id: "extra-1",
    class: { id: "class-1" },
    extraOf: { id: "class-apt" },
  };
  const seat = (userId: string, createdAt: Date) => ({
    id: `seat-${userId}`,
    userId,
    appointmentId: "class-apt",
    role: "LEARNER",
    status: "CONFIRMED",
    paymentId: null,
    createdAt,
    holdStartedAt: createdAt,
    payment: null,
  });

  it("is everyone seated on the class, less those it is hidden from", async () => {
    m.appointmentParticipant.findMany.mockResolvedValue([
      seat("early", BEFORE),
      seat("late", AFTER),
    ]);
    // The class's own Session 1 ran before both joined; the extra ran between them.
    m.class.findUnique.mockResolvedValue({
      classPlan: { lateJoinersGetPastRecordings: false },
      appointment: {
        occurrences: [
          { startsAt: new Date("2026-11-01"), completionStatus: "COMPLETED" },
        ],
      },
    });
    m.appointmentOccurrence.findMany.mockResolvedValue([
      { startsAt: RAN, completionStatus: "COMPLETED" },
    ]);
    await expect(getEventAttendeeIds(appointment, 1)).resolves.toEqual([
      "early",
    ]);
    expect(
      m.appointmentParticipant.findMany.mock.calls[0][0].where,
    ).toMatchObject({
      appointment: { classId: "class-1" },
    });
  });
});

it("names the class in the recording's title", () => {
  expect(
    generateRecordingTitle(
      { class: { classPlan: { title: "Spanish B1" } }, extraOf: {} } as never,
      RAN,
    ),
  ).toMatch(/^Class: Spanish B1 \(extra session\) - /);
});
