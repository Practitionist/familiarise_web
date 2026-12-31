/**
 * @vitest-environment node
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const findMany = vi.hoisted(() => vi.fn());
const recorded = vi.hoisted(() => vi.fn());
const config = vi.hoisted(() => vi.fn());
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    meetingPresence: { findMany },
    recording: { aggregate: recorded },
    platformVideoConfig: { findUnique: config },
  },
}));

import {
  RECEIVED_VIDEO_TIERS,
  receivedVideoUsd,
} from "../../lib/stream/list-prices";
import {
  estimateStreamVideoUsage,
  MAX_INTERVAL_MINUTES,
} from "../../lib/stream/usage-estimator";

const from = new Date("2026-10-01T00:00:00.000Z");
const to = new Date("2026-10-31T23:59:59.999Z");
const now = new Date("2026-10-15T12:00:00.000Z");
const run = () => estimateStreamVideoUsage({ from, to, now });

const plan = (screenShare: string) => ({ screenShare });
const BOOKINGS = {
  consultation: (share = "P720") => ({
    appointmentType: "CONSULTATION",
    consultation: { consultationPlan: plan(share) },
  }),
  webinar: (share = "P720") => ({
    appointmentType: "WEBINAR",
    webinar: { webinarPlan: plan(share) },
  }),
  trial: () => ({ appointmentType: "TRIAL" }),
  extraClass: (share = "P720") => ({
    appointmentType: "EXTRA_SESSION",
    class: null,
    mentorship: null,
    extraOf: {
      appointmentType: "CLASS",
      class: { classPlan: plan(share) },
      mentorship: null,
    },
  }),
};

/** One stay of `minutes`, 1,000 of which cost exactly the list price. */
function stay(
  appointment: object,
  minutes = 100,
  over: Record<string, unknown> = {},
) {
  const joinedAt = new Date("2026-10-02T10:00:00.000Z");
  return {
    joinedAt,
    leftAt: new Date(joinedAt.getTime() + minutes * 60_000),
    meeting: { endedAt: null },
    occurrence: { endsAt: null, appointment },
    ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  findMany.mockResolvedValue([]);
  recorded.mockResolvedValue({ _sum: { durationInMinutes: null } });
  config.mockResolvedValue(null);
});

describe("estimateStreamVideoUsage", () => {
  it("reads attendance and Stream's own recordings inside the window only", async () => {
    await run();
    // A call lasts 12 hours at most, so an earlier join cannot reach the window.
    expect(findMany.mock.calls[0][0].where).toEqual({
      joinedAt: { gte: new Date("2026-09-30T12:00:00.000Z"), lte: to },
    });
    expect(recorded.mock.calls[0][0].where).toEqual({
      origin: "STREAM",
      recordedAt: { gte: from, lte: to },
    });
  });

  it("counts only the part of a stay inside the window", async () => {
    const appointment = BOOKINGS.consultation();
    findMany.mockResolvedValue([
      stay(appointment, 0, {
        joinedAt: new Date("2026-09-30T23:30:00.000Z"),
        leftAt: new Date("2026-10-01T00:30:00.000Z"),
      }),
      stay(appointment, 0, {
        joinedAt: new Date("2026-09-30T22:00:00.000Z"),
        leftAt: from,
      }),
    ]);
    expect(await run()).toMatchObject({
      totalIntervals: 1,
      oneOnOneParticipantMinutes: 30,
    });
  });

  it.each([
    ["a 1:1 with no sharing", BOOKINGS.consultation("NONE"), 0.75, 0.75],
    ["a 1:1 at 720p", BOOKINGS.consultation("P720"), 0.75, 3],
    ["a 1:1 at 1080p", BOOKINGS.consultation("P1080"), 0.75, 6],
    ["a 1:1 at 1440p", BOOKINGS.consultation("P1440"), 0.75, 12],
    ["a webinar with no sharing", BOOKINGS.webinar("NONE"), 1.5, 1.5],
    ["a webinar at 720p", BOOKINGS.webinar("P720"), 1.5, 3],
    ["a webinar at 1080p", BOOKINGS.webinar("P1080"), 1.5, 6],
    ["a webinar at 1440p", BOOKINGS.webinar("P1440"), 1.5, 12],
    ["an extra class session", BOOKINGS.extraClass("P1080"), 1.5, 6],
    ["a trial, which shares nothing", BOOKINGS.trial(), 0.75, 0.75],
  ])(
    "prices %s from cameras only to sharing",
    async (_, booking, low, high) => {
      findMany.mockResolvedValue([stay(booking)]);
      expect(await run()).toMatchObject({
        lowCostUsd: low / 10,
        highCostUsd: high / 10,
      });
    },
  );

  it("counts an extra class session as group and an extra mentorship session as 1:1", async () => {
    findMany.mockResolvedValue([
      stay(BOOKINGS.extraClass(), 60),
      stay(
        {
          appointmentType: "EXTRA_SESSION",
          extraOf: { appointmentType: "MENTORSHIP" },
        },
        45,
      ),
    ]);
    expect(await run()).toMatchObject({
      groupParticipantMinutes: 60,
      oneOnOneParticipantMinutes: 45,
      totalParticipantMinutes: 105,
    });
  });

  it.each([
    ["P720", 0.6],
    ["P1080", 1.2],
  ])("adds recorded call-minutes at %s to both ends", async (quality, usd) => {
    config.mockResolvedValue({
      callTargetResolution: "P720",
      recordingQuality: quality,
    });
    recorded.mockResolvedValue({ _sum: { durationInMinutes: 100 } });
    expect(await run()).toMatchObject({
      recordingCallMinutes: 100,
      recordingCostUsd: usd,
      lowCostUsd: usd,
      highCostUsd: usd,
    });
  });

  it("prices a group camera at the staff setting, and never a 1:1", async () => {
    config.mockResolvedValue({
      callTargetResolution: "P1080",
      recordingQuality: "P720",
    });
    findMany.mockResolvedValue([stay(BOOKINGS.webinar("NONE"))]);
    expect((await run()).lowCostUsd).toBe(0.3);
    findMany.mockResolvedValue([stay(BOOKINGS.consultation("NONE"))]);
    expect((await run()).lowCostUsd).toBe(0.075);
  });

  it("falls back to meeting.endedAt, occurrence.endsAt, then now when leftAt is null, and caps at MAX_INTERVAL_MINUTES", async () => {
    const appointment = BOOKINGS.consultation();
    const at = (time: string) => new Date(`2026-10-05T${time}:00.000Z`);
    findMany.mockResolvedValue([
      stay(appointment, 0, {
        joinedAt: at("10:00"),
        leftAt: null,
        meeting: { endedAt: at("10:30") },
        occurrence: { endsAt: at("11:00"), appointment },
      }),
      stay(BOOKINGS.webinar(), 0, {
        joinedAt: at("10:00"),
        leftAt: null,
        occurrence: { endsAt: at("10:45"), appointment: BOOKINGS.webinar() },
      }),
      stay(appointment, 0, {
        joinedAt: new Date("2026-10-15T00:00:00.000Z"),
        leftAt: null,
      }),
    ]);
    expect(await run()).toMatchObject({
      oneOnOneParticipantMinutes: 30 + MAX_INTERVAL_MINUTES,
      groupParticipantMinutes: 45,
    });
  });
});

describe("receivedVideoUsd", () => {
  it.each(RECEIVED_VIDEO_TIERS)(
    "bills $name up to and including its last pixel",
    ({ maxPixels, usd }) => {
      expect(receivedVideoUsd({ width: maxPixels, height: 1 })).toBe(usd);
      expect(
        receivedVideoUsd({ width: maxPixels + 1, height: 1 }),
      ).toBeGreaterThanOrEqual(usd);
    },
  );

  it("adds every picture together", () => {
    const hd = { width: 1280, height: 720 };
    expect(receivedVideoUsd(hd)).toBe(1.5);
    expect(receivedVideoUsd(hd, hd)).toBe(3);
  });
});
