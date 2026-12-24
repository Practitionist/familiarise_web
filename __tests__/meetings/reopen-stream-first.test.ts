/**
 * @vitest-environment node
 */

/** Reopen creates the fresh Stream call first; the Meeting rotates only once that call exists. */

import { beforeEach, describe, expect, it, vi } from "vitest";
const mockGetOrCreate = vi.hoisted(() => vi.fn());
const mockMeetingUpdateMany = vi.hoisted(() => vi.fn());
const mockCallIds: string[] = vi.hoisted(() => []);
const mockUpsertUser = vi.hoisted(() =>
  vi.fn(async function (..._a: unknown[]) {
    return {};
  }),
);

vi.mock("../../lib/auth-helpers", () => ({
  requireApiAuth: async () => ({ session: { user: { id: "user-host" } } }),
}));
vi.mock("../../lib/rate-limit", () => ({
  meetingControlLimiter: {},
  applyRateLimit: async () => null,
}));
vi.mock("../../lib/meetings/access", () => ({
  hasStreamConsent: async () => true,
}));
vi.mock("../../lib/meetings/route-guard", () => ({
  meetingIdParamSchema: {
    safeParse: (v: string) => ({ success: true, data: v }),
  },
}));
const mockFence = vi.hoisted(() =>
  vi.fn(async (..._a: unknown[]) => undefined),
);
vi.mock("../../lib/stream/access-revocation", () => ({
  fenceRoomGrant: (...a: unknown[]) => mockFence(...a),
}));
vi.mock("../../lib/meetings/call-provisioning", () => ({
  roomGrantOf: (_authorized: unknown, members: unknown) => ({ members }),
  readSlotForCaller: async () => ({ slot: { id: "slot-1" } }),
  buildRoomCallPlan: async (
    _authorized: unknown,
    extension: { extendedSeconds: number },
  ) => ({
    data: {
      created_by_id: "system-video",
      settings_override: { limits: { max_duration_seconds: 6300 } },
      members: [{ user_id: "user-learner", role: "call_member" }],
      custom: { extendedSeconds: extension.extendedSeconds },
    },
  }),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    expertProfile: { findUnique: async () => ({ id: "cp-host" }) },
    collaborator: { findFirst: async () => null },
    meeting: {
      findUnique: async () => ({
        id: "ms-1",
        streamCallId: "occurrence-slot-1",
        endedAt: new Date(Date.now() - 2 * 60_000),
        endedReason: "CALL_ENDED",
        extendedSeconds: 900,
        extensionsUsed: 1,
        occurrence: {
          id: "slot-1",
          startsAt: new Date(Date.now() - 40 * 60_000),
          endsAt: new Date(Date.now() + 20 * 60_000),
          completionStatus: "SCHEDULED",
          deletedAt: null,
          expertProfileId: "cp-host",
          appointment: {
            id: "appt-1",
            appointmentType: "CONSULTATION",
            deletedAt: null,
            consultation: {
              status: "APPROVED",
              consultationPlan: { expertProfileId: "cp-host" },
            },
            mentorship: null,
            webinar: null,
            class: null,
            trial: null,
          },
        },
      }),
      updateMany: (...a: unknown[]) => mockMeetingUpdateMany(...a),
    },
  },
}));
vi.mock("../../lib/stream-client", () => ({
  streamHttpStatus: undefined,
  isStreamConfigured: () => true,
  StreamUnavailableError: class StreamUnavailableError extends Error {},
  withStreamCircuitBreaker: (fn: () => unknown) => fn(),
  getStreamChatClient: () => ({
    upsertUser: (...a: unknown[]) => mockUpsertUser(...a),
  }),
  getStreamVideoClient: () => ({
    video: {
      call: (_type: string, id: string) => {
        mockCallIds.push(id);
        return { getOrCreate: (...a: unknown[]) => mockGetOrCreate(...a) };
      },
    },
  }),
}));
vi.mock("../../lib/stream-logger", () => ({
  streamLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../../lib/observability/report", () => ({
  reportSentryError: vi.fn(),
}));

import { clearAllStreamCaches } from "../../lib/stream-cache";
import { POST as reopenPOST } from "../../app/api/meetings/[meetingId]/reopen/route";

const reopen = () =>
  reopenPOST({} as never, {
    params: Promise.resolve({ meetingId: "occurrence-slot-1" }),
  });

beforeEach(() => {
  vi.clearAllMocks();
  mockCallIds.length = 0;
  clearAllStreamCaches();
  mockMeetingUpdateMany.mockResolvedValue({ count: 1 });
  mockGetOrCreate.mockResolvedValue({ members: [] });
});

describe("POST /api/meetings/[meetingId]/reopen", () => {
  it("rotates nothing when the Stream call cannot be created", async () => {
    mockGetOrCreate.mockRejectedValueOnce(new Error("stream down"));

    const res = await reopen();

    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(mockMeetingUpdateMany).not.toHaveBeenCalled();
  });

  it("creates the call with the provisioner's payload, then CAS-rotates onto that same id", async () => {
    const res = await reopen();

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.reopened).toBe(true);
    expect(mockGetOrCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          members: [{ user_id: "user-learner", role: "call_member" }],
          custom: { extendedSeconds: 900 },
        }),
      }),
    );
    expect(mockCallIds).toEqual([body.streamCallId]);
    // The call's owner exists at Stream before the call names it.
    expect(mockUpsertUser).toHaveBeenCalledWith(
      expect.objectContaining({ id: "system-video" }),
    );
    expect(mockUpsertUser.mock.invocationCallOrder[0]).toBeLessThan(
      mockGetOrCreate.mock.invocationCallOrder[0],
    );
    expect(mockMeetingUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: "ms-1",
          streamCallId: "occurrence-slot-1",
        }),
        data: expect.objectContaining({ streamCallId: body.streamCallId }),
      }),
    );
    expect(mockGetOrCreate.mock.invocationCallOrder[0]).toBeLessThan(
      mockMeetingUpdateMany.mock.invocationCallOrder[0],
    );
    // Whoever the call was created with is re-checked once the Meeting names it.
    expect(mockFence).toHaveBeenCalledWith({
      members: [{ user_id: "user-learner", role: "call_member" }],
    });
    expect(mockMeetingUpdateMany.mock.invocationCallOrder[0]).toBeLessThan(
      mockFence.mock.invocationCallOrder[0],
    );
  });
});
