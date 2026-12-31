/**
 * @vitest-environment node
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const mockGetSession = vi.hoisted(() => vi.fn());
const mockUpsertUsersToStream = vi.hoisted(() => vi.fn());
const mockGetOrCreate = vi.hoisted(() => vi.fn());
const mockCallIds: string[] = vi.hoisted(() => []);
const mockSlotFindUnique = vi.hoisted(() => vi.fn());
const mockMeetingFindUnique = vi.hoisted(() => vi.fn());
const mockMeetingCreate = vi.hoisted(() => vi.fn());
const mockCallUpdate = vi.hoisted(() => vi.fn());
const mockMeetingFindFirst = vi.hoisted(() => vi.fn());
const mockUpdateCallMembers = vi.hoisted(() => vi.fn());
const mockParticipantFindMany = vi.hoisted(() => vi.fn());
const mockAppointmentFindUnique = vi.hoisted(() => vi.fn());
const mockVideoConfigFindUnique = vi.hoisted(() => vi.fn());
const mockCaptureException = vi.hoisted(() => vi.fn());
// The row as the database returns it: the enum's names.
const configuredQuality = {
  callTargetResolution: "P1080",
  recordingQuality: "P1080",
};
const configuredSettings = {
  video: expect.objectContaining({
    target_resolution: { width: 1920, height: 1080, bitrate: 3000000 },
  }),
  screensharing: {
    enabled: true,
    access_request_enabled: true,
    target_resolution: { width: 2560, height: 1440, bitrate: 5000000 },
  },
  recording: { mode: "available", quality: "1080p" },
};
/** A trial ignores the staff quality and its plan's choice. */
const trialSettings = {
  video: expect.objectContaining({
    target_resolution: { width: 640, height: 480, bitrate: 750000 },
  }),
  screensharing: expect.objectContaining({ enabled: false }),
  recording: { mode: "disabled", quality: "1080p" },
};

vi.mock("@sentry/nextjs", () => ({
  captureException: (...args: unknown[]) => mockCaptureException(...args),
}));
vi.mock("../../lib/auth-server", () => ({
  getSession: (...a: unknown[]) => mockGetSession(...a),
}));

vi.mock("../../lib/maintenance", () => ({
  getMaintenanceState: vi.fn().mockResolvedValue({ phase: "OFF" }),
}));

vi.mock("../../actions/stream/chat/user.action", () => ({
  upsertUsersToStream: (...a: unknown[]) => mockUpsertUsersToStream(...a),
}));

vi.mock("../../lib/stream-client", () => ({
  isStreamConfigured: vi.fn(() => true),
  withStreamCircuitBreaker: (fn: () => unknown) => fn(),
  getStreamChatClient: () => ({ upsertUser: async () => ({}) }),
  getStreamVideoClient: vi.fn(function () {
    return {
      video: {
        call: (_type: string, id: string) => {
          mockCallIds.push(id);
          return {
            getOrCreate: (...a: unknown[]) => mockGetOrCreate(...a),
            update: (...a: unknown[]) => mockCallUpdate(...a),
            updateCallMembers: (payload: unknown) =>
              mockUpdateCallMembers(id, payload),
          };
        },
      },
    };
  }),
}));

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    appointmentOccurrence: {
      findUnique: (...a: unknown[]) => mockSlotFindUnique(...a),
    },
    appointment: {
      findUnique: (...a: unknown[]) => mockAppointmentFindUnique(...a),
    },
    meeting: {
      findUnique: (...a: unknown[]) => mockMeetingFindUnique(...a),
      findFirst: (...a: unknown[]) => mockMeetingFindFirst(...a),
      create: (...a: unknown[]) => mockMeetingCreate(...a),
    },
    appointmentParticipant: {
      findMany: (...a: unknown[]) => mockParticipantFindMany(...a),
    },
    platformVideoConfig: {
      findUnique: (...a: unknown[]) => mockVideoConfigFindUnique(...a),
    },
  },
}));

const mockSettleLapsed = vi.hoisted(() =>
  vi.fn(async (_appointmentId: string) => false),
);
vi.mock("../../lib/booking/reschedule-lapse", () => ({
  settleLapsedProposal: (appointmentId: string) =>
    mockSettleLapsed(appointmentId),
}));

vi.mock("../../lib/stream-logger", () => ({
  streamLogger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

import {
  CALL_DURATION_GRACE_MS,
  MAX_CALL_DURATION_MS,
  MIN_CALL_DURATION_MS,
  resolveMaxCallDurationSeconds,
} from "../../lib/meetings/duration-cap";
import {
  buildCallSettingsOverride,
  isAwaitingHostGoLive,
} from "../../lib/meetings/room-ready";
import { DEFAULT_VIDEO_CONFIG } from "../../lib/stream/video-quality";
import { provisionAppointmentMeeting } from "../../actions/stream/meetings/meeting.action";

beforeEach(() => {
  vi.clearAllMocks();
  mockCallIds.length = 0;
  mockVideoConfigFindUnique.mockResolvedValue(null);
});

describe("lib/meetings/duration-cap", () => {
  it("sets MIN_CALL_DURATION_MS to 45 minutes so a 30-minute Trial gets a 75-minute (4500s) cap", () => {
    expect(MIN_CALL_DURATION_MS).toBe(45 * 60 * 1000);
    expect(CALL_DURATION_GRACE_MS).toBe(30 * 60 * 1000);
    expect(MAX_CALL_DURATION_MS).toBe(12 * 60 * 60 * 1000);

    const startsAt = new Date("2026-10-03T10:00:00.000Z");
    const endsAt = new Date("2026-10-03T10:30:00.000Z");

    expect(resolveMaxCallDurationSeconds({ endsAt }, startsAt)).toBe(4500);
  });

  it("computes 105 minutes (6300s) for a 60-minute consultation", () => {
    const startsAt = new Date("2026-10-03T10:00:00.000Z");
    const endsAt = new Date("2026-10-03T11:00:00.000Z");

    expect(resolveMaxCallDurationSeconds({ endsAt }, startsAt)).toBe(6300);
  });
});

describe("buildCallSettingsOverride & isAwaitingHostGoLive", () => {
  const build = (appointmentType: string, maxDurationSeconds: number | null) =>
    buildCallSettingsOverride(
      appointmentType,
      maxDurationSeconds,
      undefined,
      DEFAULT_VIDEO_CONFIG,
      "P720",
    );
  const qualitySettings = {
    screensharing: {
      enabled: true,
      access_request_enabled: true,
      target_resolution: { width: 1280, height: 720, bitrate: 1500000 },
    },
    recording: { mode: "available", quality: "720p" },
  };
  const targetResolution720 = { width: 1280, height: 720, bitrate: 1500000 };

  it("gives 1:1 session types the configured video quality and limits.max_duration_seconds only when set", () => {
    const pairSettings = {
      video: {
        enabled: true,
        camera_default_on: true,
        camera_facing: "front",
        access_request_enabled: true,
        target_resolution: targetResolution720,
      },
      ...qualitySettings,
    };
    for (const appointmentType of ["CONSULTATION", "MENTORSHIP"]) {
      expect(build(appointmentType, 4500)).toEqual({
        ...pairSettings,
        limits: { max_duration_seconds: 4500 },
      });
      expect(build(appointmentType, null)).toEqual(pairSettings);
    }
  });

  it("enables backstage and complete muted access-request stage settings for WEBINAR and CLASS (#2010)", () => {
    const expectedOneToManySettings = {
      backstage: {
        enabled: true,
        join_ahead_time_seconds: 900,
      },
      audio: {
        mic_default_on: false,
        speaker_default_on: true,
        default_device: "speaker",
        access_request_enabled: true,
        opus_dtx_enabled: true,
        redundant_coding_enabled: true,
      },
      video: {
        enabled: true,
        camera_default_on: false,
        camera_facing: "front",
        access_request_enabled: true,
        target_resolution: targetResolution720,
      },
      ...qualitySettings,
    };

    for (const appointmentType of ["WEBINAR", "CLASS"]) {
      expect(build(appointmentType, 4500)).toEqual({
        ...expectedOneToManySettings,
        limits: { max_duration_seconds: 4500 },
      });
      expect(build(appointmentType, null)).toEqual(expectedOneToManySettings);
    }
  });

  it("carries staff-chosen quality into 1:1 and 1:N payloads", () => {
    const chosen = {
      callTargetResolution: "1080p",
      recordingQuality: "1080p",
    } as const;
    for (const appointmentType of ["CONSULTATION", "WEBINAR"]) {
      expect(
        buildCallSettingsOverride(
          appointmentType,
          null,
          undefined,
          chosen,
          "P720",
        ),
      ).toMatchObject({
        video: {
          target_resolution: { width: 1920, height: 1080, bitrate: 3000000 },
        },
        screensharing: { target_resolution: targetResolution720 },
        recording: { quality: "1080p" },
      });
    }
  });

  it("only reports awaiting Go Live when backstage is enabled on a 1-to-Many session", () => {
    expect(
      isAwaitingHostGoLive({
        appointmentType: "WEBINAR",
        isCallLive: false,
        isBackstageEnabled: false,
      }),
    ).toBe(false);
    expect(
      isAwaitingHostGoLive({
        appointmentType: "WEBINAR",
        isCallLive: false,
        isBackstageEnabled: true,
      }),
    ).toBe(true);
    expect(
      isAwaitingHostGoLive({
        appointmentType: "WEBINAR",
        isCallLive: true,
        isBackstageEnabled: true,
      }),
    ).toBe(false);
    expect(
      isAwaitingHostGoLive({
        appointmentType: "CONSULTATION",
        isCallLive: false,
        isBackstageEnabled: true,
      }),
    ).toBe(false);
  });
});

describe("provisionAppointmentMeeting", () => {
  it("retains max_duration_seconds even when a participant lacks Stream consent (droppedIds)", async () => {
    const startsAt = new Date(Date.now() + 5 * 60 * 1000);
    const endsAt = new Date(startsAt.getTime() + 30 * 60 * 1000);

    mockGetSession.mockResolvedValue({
      user: {
        id: "host-1",
        role: "EXPERT",
        expertProfileId: "cp-host",
        banned: false,
      },
    });
    mockMeetingFindUnique.mockResolvedValue(null);
    mockAppointmentFindUnique.mockResolvedValue({ organizationId: null });
    mockMeetingCreate.mockResolvedValue({
      id: "meeting-1",
      streamCallId: "occurrence-slot-1",
    });
    mockSlotFindUnique.mockResolvedValue({
      id: "slot-1",
      startsAt,
      endsAt,
      isTentative: false,
      completionStatus: "SCHEDULED",
      deletedAt: null,
      appointmentId: "appt-1",
      expertProfileId: "cp-host",
      appointment: {
        appointmentType: "CONSULTATION",
        organizationId: null,
        deletedAt: null,
        participants: [],
        consultation: {
          status: "APPROVED",
          consultationPlan: {
            title: "Career Session",
            screenShare: "P1440",
            expertProfile: {
              id: "cp-host",
              userId: "host-1",
              user: { name: "Dr. Host" },
            },
          },
        },
        mentorship: null,
        webinar: null,
        class: null,
        trial: null,
      },
    });
    mockParticipantFindMany.mockResolvedValue([
      { user: { id: "learner-no-consent", name: "Learner" } },
    ]);
    mockUpsertUsersToStream.mockResolvedValue({
      droppedIds: ["learner-no-consent"],
    });
    mockGetOrCreate.mockResolvedValue({ members: [] });
    mockVideoConfigFindUnique.mockResolvedValue(configuredQuality);

    const res = await provisionAppointmentMeeting({
      id: "slot-1",
      startsAt,
      endsAt,
      isTentative: false,
      appointmentId: "appt-1",
    });

    expect(res).toEqual({ ok: true, streamCallId: "occurrence-slot-1" });
    // A confirmed session never reaches the lapse check.
    expect(mockSettleLapsed).not.toHaveBeenCalled();
    expect(mockGetOrCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          members: [{ user_id: "host-1", role: "host" }],
          settings_override: expect.objectContaining({
            ...configuredSettings,
            limits: { max_duration_seconds: 4500, max_participants: 6 },
          }),
        }),
      }),
    );
  });

  it("two first visits a moment apart both get the room, and one Meeting row exists", async () => {
    const startsAt = new Date(Date.now() + 5 * 60 * 1000);
    const endsAt = new Date(startsAt.getTime() + 30 * 60 * 1000);
    mockGetSession.mockResolvedValue({
      user: {
        id: "host-1",
        role: "EXPERT",
        expertProfileId: "cp-host",
        banned: false,
      },
    });
    mockAppointmentFindUnique.mockResolvedValue({ organizationId: null });
    const rows: { id: string; streamCallId: string }[] = [];
    mockMeetingFindUnique.mockImplementation(async () => rows[0] ?? null);
    mockMeetingCreate.mockImplementation(
      async ({ data }: { data: { streamCallId: string } }) => {
        if (rows.length > 0) {
          throw Object.assign(new Error("Unique constraint failed"), {
            code: "P2002",
          });
        }
        rows.push({ id: "meeting-1", streamCallId: data.streamCallId });
        return rows[0];
      },
    );
    mockSlotFindUnique.mockResolvedValue({
      id: "slot-1",
      startsAt,
      endsAt,
      isTentative: false,
      completionStatus: "SCHEDULED",
      deletedAt: null,
      appointmentId: "appt-1",
      expertProfileId: "cp-host",
      appointment: {
        appointmentType: "TRIAL",
        organizationId: null,
        deletedAt: null,
        participants: [],
        consultation: null,
        mentorship: null,
        webinar: null,
        class: null,
        trial: {
          status: "SCHEDULED",
          mentorshipPlan: {
            title: "Trial Session",
            expertProfile: {
              id: "cp-host",
              userId: "host-1",
              user: { name: "Dr. Host" },
            },
          },
        },
      },
    });
    mockParticipantFindMany.mockResolvedValue([]);
    mockUpsertUsersToStream.mockResolvedValue({ droppedIds: [] });
    mockGetOrCreate.mockResolvedValue({ members: [] });
    mockVideoConfigFindUnique.mockResolvedValue(configuredQuality);

    const results = await Promise.all([
      provisionAppointmentMeeting({ id: "slot-1" }),
      provisionAppointmentMeeting({ id: "slot-1" }),
    ]);

    expect(results).toEqual([
      { ok: true, streamCallId: "occurrence-slot-1" },
      { ok: true, streamCallId: "occurrence-slot-1" },
    ]);
    expect(rows).toHaveLength(1);
    expect(mockGetOrCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          settings_override: expect.objectContaining(trialSettings),
        }),
      }),
    );
    expect(mockCaptureException).not.toHaveBeenCalled();
    expect(mockMeetingCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ appointmentOccurrenceId: "slot-1" }),
    });
  });

  it("opens the original session once an unanswered move has lapsed, with nothing else called", async () => {
    const startsAt = new Date(Date.now() + 5 * 60 * 1000);
    const endsAt = new Date(startsAt.getTime() + 30 * 60 * 1000);
    mockGetSession.mockResolvedValue({
      user: {
        id: "host-1",
        role: "EXPERT",
        expertProfileId: "cp-host",
        banned: false,
      },
    });
    mockMeetingFindUnique.mockResolvedValue(null);
    mockAppointmentFindUnique.mockResolvedValue({ organizationId: null });
    mockMeetingCreate.mockResolvedValue({
      id: "meeting-1",
      streamCallId: "occurrence-slot-1",
    });
    const slot = (released: boolean) => ({
      id: "slot-1",
      startsAt,
      endsAt,
      isTentative: released,
      completionStatus: released ? "RESCHEDULED" : "SCHEDULED",
      deletedAt: null,
      appointmentId: "appt-1",
      expertProfileId: "cp-host",
      appointment: {
        appointmentType: "TRIAL",
        organizationId: null,
        deletedAt: null,
        participants: [],
        consultation: null,
        mentorship: null,
        webinar: null,
        class: null,
        trial: {
          status: "SCHEDULED",
          mentorshipPlan: {
            title: "Trial Session",
            expertProfile: {
              id: "cp-host",
              userId: "host-1",
              user: { name: "Dr. Host" },
            },
          },
        },
      },
    });
    let lapsed = false;
    mockSlotFindUnique.mockImplementation(async () => slot(!lapsed));
    mockSettleLapsed.mockImplementation(async () => {
      lapsed = true;
      return true;
    });
    mockParticipantFindMany.mockResolvedValue([]);
    mockUpsertUsersToStream.mockResolvedValue({ droppedIds: [] });
    mockGetOrCreate.mockResolvedValue({ members: [] });

    const res = await provisionAppointmentMeeting({ id: "slot-1" });

    expect(mockSettleLapsed).toHaveBeenCalledWith("appt-1");
    expect(res).toEqual({ ok: true, streamCallId: "occurrence-slot-1" });
  });

  it("takes the new members back out of a room whose Meeting row could not be saved", async () => {
    const startsAt = new Date(Date.now() + 5 * 60 * 1000);
    const endsAt = new Date(startsAt.getTime() + 30 * 60 * 1000);
    mockGetSession.mockResolvedValue({
      user: {
        id: "host-1",
        role: "EXPERT",
        expertProfileId: "cp-host",
      },
    });
    mockMeetingFindUnique.mockResolvedValue(null);
    mockMeetingFindFirst.mockResolvedValue(null);
    mockAppointmentFindUnique.mockResolvedValue({ organizationId: null });
    mockMeetingCreate.mockRejectedValue(new Error("db down"));
    mockSlotFindUnique.mockResolvedValue({
      id: "slot-1",
      startsAt,
      endsAt,
      isTentative: false,
      completionStatus: "SCHEDULED",
      deletedAt: null,
      appointmentId: "appt-1",
      expertProfileId: "cp-host",
      appointment: {
        appointmentType: "TRIAL",
        organizationId: null,
        deletedAt: null,
        participants: [],
        consultation: null,
        mentorship: null,
        webinar: null,
        class: null,
        trial: {
          status: "SCHEDULED",
          mentorshipPlan: {
            title: "Trial Session",
            expertProfile: {
              id: "cp-host",
              userId: "host-1",
              user: { name: "Dr. Host" },
            },
          },
        },
      },
    });
    mockParticipantFindMany.mockResolvedValue([
      { user: { id: "client-1", name: "Client" } },
    ]);
    mockUpsertUsersToStream.mockResolvedValue({ droppedIds: [] });
    mockGetOrCreate.mockResolvedValue({ members: [] });
    mockUpdateCallMembers.mockResolvedValue({});

    await expect(
      provisionAppointmentMeeting({
        id: "slot-1",
        startsAt,
        endsAt,
        isTentative: false,
        appointmentId: "appt-1",
      }),
    ).rejects.toThrow("db down");

    expect(mockMeetingFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { streamCallId: "occurrence-slot-1" } }),
    );
    expect(mockUpdateCallMembers).toHaveBeenCalledWith("occurrence-slot-1", {
      remove_members: ["host-1", "client-1"],
    });
  });

  it("refuses a room whose Meeting an upload's verify saved ended meanwhile, and takes the new members back out", async () => {
    const startsAt = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const endsAt = new Date(startsAt.getTime() + 30 * 60 * 1000);
    mockGetSession.mockResolvedValue({
      user: {
        id: "host-1",
        role: "EXPERT",
        expertProfileId: "cp-host",
      },
    });
    // The first read finds no room; the verify then saves its ended one first.
    const sealed = {
      id: "meeting-upload",
      streamCallId: "occurrence-slot-1",
      endedAt: endsAt,
      endedReason: "STREAM_NOT_FOUND",
    };
    mockMeetingFindUnique.mockResolvedValueOnce(null).mockResolvedValue(sealed);
    mockMeetingFindFirst.mockResolvedValue(sealed);
    mockAppointmentFindUnique.mockResolvedValue({ organizationId: null });
    mockMeetingCreate.mockRejectedValue(
      Object.assign(new Error("Unique constraint failed"), { code: "P2002" }),
    );
    mockSlotFindUnique.mockResolvedValue({
      id: "slot-1",
      startsAt,
      endsAt,
      isTentative: false,
      completionStatus: "SCHEDULED",
      deletedAt: null,
      appointmentId: "appt-1",
      expertProfileId: "cp-host",
      appointment: {
        appointmentType: "TRIAL",
        organizationId: null,
        deletedAt: null,
        participants: [],
        consultation: null,
        mentorship: null,
        webinar: null,
        class: null,
        trial: {
          status: "SCHEDULED",
          mentorshipPlan: {
            title: "Trial Session",
            expertProfile: {
              id: "cp-host",
              userId: "host-1",
              user: { name: "Dr. Host" },
            },
          },
        },
      },
    });
    mockParticipantFindMany.mockResolvedValue([
      { user: { id: "client-1", name: "Client" } },
    ]);
    mockUpsertUsersToStream.mockResolvedValue({ droppedIds: [] });
    mockGetOrCreate.mockResolvedValue({ members: [] });
    mockUpdateCallMembers.mockResolvedValue({});

    const res = await provisionAppointmentMeeting({
      id: "slot-1",
      startsAt,
      endsAt,
      isTentative: false,
      appointmentId: "appt-1",
    });

    expect(res).toEqual({
      ok: false,
      refusal: "This session has already ended.",
    });
    expect(mockUpdateCallMembers).toHaveBeenCalledWith("occurrence-slot-1", {
      remove_members: ["host-1", "client-1"],
    });
  });

  it.each([
    [
      "an ended room an upload's verify saved",
      { endedAt: new Date(), endedReason: "STREAM_NOT_FOUND" },
      true,
    ],
    [
      "a live room a concurrent visit saved",
      { endedAt: null, endedReason: null },
      false,
    ],
  ])(
    "when the recheck before the save refuses, %s decides whether the new members leave the call",
    async (_label, meeting, removed) => {
      const startsAt = new Date(Date.now() - 2 * 60 * 60 * 1000);
      const endsAt = new Date(startsAt.getTime() + 30 * 60 * 1000);
      mockGetSession.mockResolvedValue({
        user: {
          id: "host-1",
          role: "EXPERT",
          expertProfileId: "cp-host",
        },
      });
      mockMeetingFindUnique.mockResolvedValue(null);
      const saved = {
        id: "meeting-x",
        streamCallId: "occurrence-slot-1",
        ...meeting,
      };
      mockMeetingFindFirst.mockResolvedValue(saved);
      mockAppointmentFindUnique.mockResolvedValue({ organizationId: null });
      const slot = (ended: boolean) => ({
        id: "slot-1",
        startsAt,
        endsAt,
        isTentative: false,
        completionStatus: "SCHEDULED",
        deletedAt: null,
        appointmentId: "appt-1",
        expertProfileId: "cp-host",
        meeting: ended
          ? { endedAt: endsAt, endedReason: "STREAM_NOT_FOUND" }
          : null,
        appointment: {
          appointmentType: "TRIAL",
          organizationId: null,
          deletedAt: null,
          participants: [],
          consultation: null,
          mentorship: null,
          webinar: null,
          class: null,
          trial: {
            status: "SCHEDULED",
            mentorshipPlan: {
              title: "Trial Session",
              expertProfile: {
                id: "cp-host",
                userId: "host-1",
                user: { name: "Dr. Host" },
              },
            },
          },
        },
      });
      // The occurrence reads as ended only once the call exists: the verify committed in between.
      mockSlotFindUnique.mockImplementation(async () =>
        slot(mockGetOrCreate.mock.calls.length > 0),
      );
      mockParticipantFindMany.mockResolvedValue([
        { user: { id: "client-1", name: "Client" } },
      ]);
      mockUpsertUsersToStream.mockResolvedValue({ droppedIds: [] });
      mockGetOrCreate.mockResolvedValue({ members: [] });
      mockUpdateCallMembers.mockResolvedValue({});

      await expect(
        provisionAppointmentMeeting({
          id: "slot-1",
          startsAt,
          endsAt,
          isTentative: false,
          appointmentId: "appt-1",
        }),
      ).rejects.toThrow("This session has already ended.");

      expect(mockUpdateCallMembers.mock.calls).toEqual(
        removed
          ? [["occurrence-slot-1", { remove_members: ["host-1", "client-1"] }]]
          : [],
      );
    },
  );

  it("caps a webinar room at the instance override plus headroom, excluding host and presenter roles", async () => {
    const startsAt = new Date(Date.now() + 5 * 60 * 1000);
    const endsAt = new Date(startsAt.getTime() + 60 * 60 * 1000);

    mockGetSession.mockResolvedValue({
      user: {
        id: "host-1",
        role: "EXPERT",
        expertProfileId: "cp-host",
        banned: false,
      },
    });
    mockMeetingFindUnique.mockResolvedValue(null);
    mockAppointmentFindUnique.mockResolvedValue({ organizationId: null });
    mockMeetingCreate.mockResolvedValue({ id: "m", streamCallId: "c" });
    mockSlotFindUnique.mockResolvedValue({
      id: "slot-w",
      startsAt,
      endsAt,
      isTentative: false,
      completionStatus: "SCHEDULED",
      deletedAt: null,
      appointmentId: "appt-w",
      expertProfileId: "cp-host",
      appointment: {
        appointmentType: "WEBINAR",
        organizationId: null,
        deletedAt: null,
        participants: [],
        consultation: null,
        mentorship: null,
        class: null,
        trial: null,
        webinar: {
          maxParticipants: 150,
          webinarPlan: {
            maxParticipants: 100,
            title: "Launch webinar",
            screenShare: "P1440",
            collaborators: [],
            expertProfile: {
              id: "cp-host",
              userId: "host-1",
              user: { name: "Host" },
            },
          },
        },
      },
    });
    mockUpsertUsersToStream.mockResolvedValue({ droppedIds: [] });
    mockGetOrCreate.mockResolvedValue({ members: [] });
    mockVideoConfigFindUnique.mockResolvedValue(configuredQuality);

    await provisionAppointmentMeeting({
      id: "slot-w",
      startsAt,
      endsAt,
      isTentative: false,
      appointmentId: "appt-w",
    });

    expect(mockGetOrCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          settings_override: expect.objectContaining({
            ...configuredSettings,
            limits: {
              max_duration_seconds: 6300,
              max_participants: 155,
              max_participants_exclude_roles: ["host", "co_presenter", "admin"],
            },
          }),
        }),
      }),
    );
  });

  it("refuses a stranger before the booking-status refusal and writes nothing", async () => {
    const startsAt = new Date(Date.now() + 60 * 60 * 1000);
    const endsAt = new Date(startsAt.getTime() + 60 * 60 * 1000);

    mockGetSession.mockResolvedValue({
      user: {
        id: "stranger-1",
        role: "LEARNER",
        expertProfileId: null,
        banned: false,
      },
    });
    mockMeetingFindUnique.mockResolvedValue(null);
    mockSlotFindUnique.mockResolvedValue({
      id: "slot-cancelled",
      startsAt,
      endsAt,
      isTentative: false,
      completionStatus: "CANCELLED",
      deletedAt: null,
      appointmentId: "appt-cancelled",
      expertProfileId: "cp-host",
      appointment: {
        appointmentType: "CONSULTATION",
        organizationId: null,
        participants: [],
        consultation: {
          status: "CANCELLED",
          consultationPlan: {
            title: "1:1 Consultation",
            expertProfile: {
              id: "cp-host",
              userId: "host-1",
              user: { name: "Host" },
            },
          },
        },
        mentorship: null,
        webinar: null,
        class: null,
        trial: null,
      },
    });

    await expect(
      provisionAppointmentMeeting({
        id: "slot-cancelled",
        startsAt,
        endsAt,
        isTentative: false,
      }),
    ).resolves.toEqual({
      ok: false,
      refusal: "You are not a participant in this session.",
    });
    expect(mockGetOrCreate).not.toHaveBeenCalled();
    expect(mockMeetingCreate).not.toHaveBeenCalled();
  });

  it("recreates a missing call for an existing Meeting row with full settings", async () => {
    const startsAt = new Date(Date.now() + 5 * 60 * 1000);
    const endsAt = new Date(startsAt.getTime() + 60 * 60 * 1000);

    mockGetSession.mockResolvedValue({
      user: {
        id: "host-1",
        role: "EXPERT",
        expertProfileId: "cp-host",
        banned: false,
      },
    });
    mockMeetingFindUnique.mockResolvedValue({
      id: "meeting-seed",
      streamCallId: "seed-room-uuid",
      endedAt: null,
      endedReason: null,
    });
    mockSlotFindUnique.mockResolvedValue({
      id: "slot-2",
      startsAt,
      endsAt,
      isTentative: false,
      completionStatus: "SCHEDULED",
      deletedAt: null,
      appointmentId: "appt-2",
      expertProfileId: "cp-host",
      appointment: {
        appointmentType: "WEBINAR",
        organizationId: null,
        deletedAt: null,
        participants: [],
        consultation: null,
        mentorship: null,
        webinar: {
          status: "SCHEDULED",
          webinarPlan: {
            title: "Webinar",
            expertProfile: {
              id: "cp-host",
              userId: "host-1",
              user: { name: "Host" },
            },
            collaborators: [],
          },
        },
        class: null,
        trial: null,
      },
    });
    mockParticipantFindMany.mockResolvedValue([]);
    mockUpsertUsersToStream.mockResolvedValue({});
    // The call was opened for a time the session has since left.
    const held = {
      starts_at: new Date(startsAt.getTime() - 24 * 60 * 60 * 1000),
      custom: { sessionStartsAt: "earlier", activeStageBanner: "kept" },
    };
    mockGetOrCreate.mockResolvedValue({
      created: false,
      members: [],
      call: held,
    });

    const res = await provisionAppointmentMeeting({
      id: "slot-2",
      startsAt,
      endsAt,
    });

    expect(res).toEqual({ ok: true, streamCallId: "seed-room-uuid" });
    expect([...new Set(mockCallIds)]).toEqual(["seed-room-uuid"]);
    expect(mockGetOrCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          created_by_id: "system-video",
          settings_override: expect.objectContaining({
            backstage: expect.objectContaining({ enabled: true }),
          }),
        }),
      }),
    );
    expect(mockMeetingCreate).not.toHaveBeenCalled();
    expect(mockCallUpdate).toHaveBeenCalledExactlyOnceWith({
      starts_at: startsAt,
      custom: expect.objectContaining({
        sessionStartsAt: startsAt.toISOString(),
        activeStageBanner: "kept",
      }),
    });

    // Once the call holds the session's time, opening it again writes nothing.
    const [{ custom }] = mockCallUpdate.mock.calls[0];
    mockCallUpdate.mockClear();
    mockGetOrCreate.mockResolvedValue({
      members: [],
      call: { starts_at: startsAt, custom },
    });
    await provisionAppointmentMeeting({ id: "slot-2", startsAt, endsAt });
    expect(mockCallUpdate).not.toHaveBeenCalled();
  });
});
