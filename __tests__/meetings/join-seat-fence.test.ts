/**
 * @vitest-environment node
 */

/**
 * The join route's seat fence after the membership write: a seat check that
 * cannot be read never admits a client, admits the host, and leaves a durable
 * intent that the sweep later drives without ever removing the host.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const mockGuard = vi.hoisted(() => vi.fn());
const mockUpdateCallMembers = vi.hoisted(() => vi.fn());
const mockUpdateUserPermissions = vi.hoisted(() => vi.fn());
const mockReport = vi.hoisted(() => vi.fn());

vi.mock("../../lib/meetings/route-guard", () => ({
  guardMeetingRoute: (...a: unknown[]) => mockGuard(...a),
}));
vi.mock("../../lib/rate-limit", () => ({ meetingJoinLimiter: {} }));
vi.mock("../../lib/meetings/room-ready", () => ({
  isOneToManyAppointmentType: (t: string | null) =>
    t === "WEBINAR" || t === "CLASS",
}));
vi.mock("../../actions/stream/chat/user.action", () => ({
  upsertUsersToStream: vi.fn(async function () {
    return { users: {} };
  }),
}));
vi.mock("../../lib/stream-client", () => ({
  isStreamConfigured: () => true,
  isExpectedStreamError: () => false,
  streamHttpStatus: () => null,
  streamErrorCode: () => null,
  StreamUnavailableError: class StreamUnavailableError extends Error {},
  withStreamCircuitBreaker: (fn: () => unknown) => fn(),
  getStreamChatClient: () => ({
    channel: () => ({
      removeMembers: vi.fn(async function () {
        return {};
      }),
    }),
  }),
  getStreamVideoClient: () => ({
    video: {
      call: (_type: string, id: string) => ({
        updateCallMembers: (payload: unknown) =>
          mockUpdateCallMembers(id, payload),
        queryMembers: vi.fn(async function () {
          return { members: [] };
        }),
        updateUserPermissions: (payload: unknown) =>
          mockUpdateUserPermissions(payload),
        get: vi.fn(async function () {
          return { call: {} };
        }),
      }),
    },
  }),
}));
vi.mock("../../lib/stream-logger", () => ({
  streamLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../../lib/observability/report", () => ({
  reportSentryError: (...a: unknown[]) => mockReport(...a),
}));
const mockCaptureThrottled = vi.hoisted(() => vi.fn());
vi.mock("../../lib/observability/throttled-capture", () => ({
  captureThrottled: (...a: unknown[]) => mockCaptureThrottled(...a),
}));
vi.mock("../../lib/stream/dm-eligibility", () => ({
  isDmContextEligible: vi.fn(async () => false),
  isDmChannelIdEligible: vi.fn(async () => false),
}));
vi.mock("../../lib/stream/event-channel-service", () => ({
  removeUsersFromEventChannel: vi.fn(async function () {
    return { failedUserIds: [] };
  }),
}));

const mockPrisma = vi.hoisted(() => ({
  appointment: { findUnique: vi.fn() },
  appointmentParticipant: { findMany: vi.fn(async () => []) },
  user: { findMany: vi.fn(async () => []) },
  collaborator: { findMany: vi.fn(async () => []) },
  meeting: {
    findMany: vi.fn(async () => [{ id: "m1", streamCallId: "occurrence-1" }]),
    findFirst: vi.fn(async () => null),
    findUnique: vi.fn(async function () {
      return { isRecording: false };
    }),
  },
  streamRevocationOutbox: {
    updateMany: vi.fn(async function () {
      return { count: 0 };
    }),
    createMany: vi.fn(async function () {
      return { count: 1 };
    }),
    findMany: vi.fn(async () => []),
  },
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  get default() {
    return mockPrisma;
  },
}));

import { POST } from "../../app/api/meetings/[meetingId]/join/route";
import { redriveAccessRevocation } from "../../lib/stream/access-revocation";

const webinarContext = {
  deletedAt: null,
  organizationId: null,
  occurrences: [{ expertProfileId: "cp-host" }],
  extras: [],
  webinar: {
    id: "w1",
    status: "SCHEDULED",
    webinarPlan: {
      id: "plan-1",
      organizationId: null,
      expertProfile: { userId: "host-1" },
      collaborators: [],
    },
  },
  class: null,
  consultation: null,
  mentorship: null,
  trial: null,
};

function admit(
  userId: string,
  role: "host" | "participant",
  crew: { speakingCrew?: boolean } = {},
) {
  mockGuard.mockResolvedValue({
    ok: true,
    userId,
    meetingId: "m1",
    access: {
      hasAccess: true,
      role,
      ...crew,
      streamCallId: "occurrence-1",
      appointment: { id: "appt-1", appointmentType: "WEBINAR" },
      occurrence: { id: "occ-1" },
    },
  });
}

const join = () =>
  POST({} as never, { params: Promise.resolve({ meetingId: "m1" }) });

const removals = () =>
  mockUpdateCallMembers.mock.calls.filter(
    ([, payload]) => (payload as { remove_members?: unknown }).remove_members,
  );

beforeEach(() => {
  vi.clearAllMocks();
  mockUpdateCallMembers.mockResolvedValue({});
  mockUpdateUserPermissions.mockResolvedValue({});
  // The grant lands, then the database fails the post-write seat check.
  mockPrisma.appointment.findUnique.mockRejectedValueOnce(
    new Error("connection reset"),
  );
});

describe("join when the post-grant seat check fails", () => {
  it("refuses a participant with a retryable 503 and persists the grant for the sweep", async () => {
    admit("attendee-1", "participant");

    const res = await join();

    expect(res.status).toBe(503);
    await expect(res.json()).resolves.toEqual({
      error: "We could not confirm your booking. Please try again.",
      code: "SEAT_UNVERIFIED",
    });
    expect(mockPrisma.streamRevocationOutbox.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: [
          expect.objectContaining({
            kind: "SEAT_ACCESS_REVOKE",
            userId: "attendee-1",
            planId: "appt-1",
          }),
        ],
      }),
    );
    expect(mockCaptureThrottled).toHaveBeenCalledTimes(1);
    expect(mockCaptureThrottled).toHaveBeenCalledWith(
      "stream.seat.fenceGrant",
      expect.any(Error),
      expect.objectContaining({ op: "seat.fenceGrant" }),
    );
  });

  it("admits the host, and the sweep's later drive of the intent never removes them", async () => {
    admit("host-1", "host");

    const res = await join();

    expect(res.status).toBe(200);
    expect(mockPrisma.streamRevocationOutbox.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: [expect.objectContaining({ userId: "host-1" })],
      }),
    );

    mockPrisma.appointment.findUnique.mockResolvedValue(webinarContext);
    await expect(
      redriveAccessRevocation({
        kind: "SEAT_ACCESS_REVOKE",
        userId: "host-1",
        planId: "appt-1",
        planType: null,
        createdAt: new Date(),
      }),
    ).resolves.toBeNull();
    expect(removals()).toHaveLength(0);
  });

  it("still takes the room back once the sweep reads a lapsed client seat", async () => {
    admit("attendee-1", "participant");
    await join();

    mockPrisma.appointment.findUnique.mockResolvedValue(webinarContext);
    await expect(
      redriveAccessRevocation({
        kind: "SEAT_ACCESS_REVOKE",
        userId: "attendee-1",
        planId: "appt-1",
        planType: null,
        createdAt: new Date(),
      }),
    ).resolves.toBeNull();
    expect(removals()).toEqual([
      ["occurrence-1", { remove_members: ["attendee-1"] }],
    ]);
  });
  it("fences the landed membership when a later Stream write in the join throws", async () => {
    admit("attendee-1", "participant", { speakingCrew: true });
    mockUpdateUserPermissions.mockRejectedValueOnce(new Error("timeout"));

    const res = await join();

    expect(res.status).toBe(500);
    expect(mockUpdateCallMembers).toHaveBeenCalledWith("occurrence-1", {
      update_members: [{ user_id: "attendee-1", role: "call_member" }],
    });
    // The seat check could not be read, so the grant is left to the sweep as a durable intent.
    expect(mockPrisma.streamRevocationOutbox.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: [
          expect.objectContaining({
            kind: "SEAT_ACCESS_REVOKE",
            userId: "attendee-1",
            planId: "appt-1",
          }),
        ],
      }),
    );
  });
});
