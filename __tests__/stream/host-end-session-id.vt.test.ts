/**
 * @vitest-environment node
 */

/** A host's end records the session Stream names only if no newer join recorded one while Stream was asked. */
import { beforeEach, expect, it, vi } from "vitest";
const mockFindUnique = vi.hoisted(() => vi.fn());
const mockUpdateMany = vi.hoisted(() => vi.fn());
const mockCallGet = vi.hoisted(() => vi.fn());

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    meeting: {
      findUnique: (...a: unknown[]) => mockFindUnique(...a),
      updateMany: (...a: unknown[]) => mockUpdateMany(...a),
    },
  },
}));
vi.mock("../../lib/stream-client", () => ({
  isStreamConfigured: () => true,
  withStreamCircuitBreaker: (fn: () => unknown) => fn(),
  getStreamVideoClient: () => ({
    video: { call: () => ({ get: (...a: unknown[]) => mockCallGet(...a) }) },
  }),
}));
vi.mock("../../lib/stream-logger", () => ({
  streamLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { recordMeetingEndedSynchronously } from "../../lib/stream/session-handlers";

const lastJoinedAt = new Date("2026-11-23T14:00:00Z");
const endedAt = new Date("2026-11-23T21:56:00Z");

beforeEach(() => {
  vi.clearAllMocks();
  mockFindUnique.mockResolvedValue({
    id: "m-1",
    streamCallId: "occurrence-o-1",
    endedAt: null,
    endedReason: null,
    lastStreamSessionId: "A",
    lastJoinedAt,
    occurrence: { id: "o-1", startsAt: new Date("2026-11-23T08:00:00Z") },
  });
  mockCallGet.mockResolvedValue({ call: { session: { id: "B" } } });
});

it("records Stream's session with the end only while the room still holds the session and join it read", async () => {
  mockUpdateMany.mockResolvedValue({ count: 1 });

  await recordMeetingEndedSynchronously("occurrence-o-1", endedAt);

  expect(mockUpdateMany).toHaveBeenCalledTimes(1);
  expect(mockUpdateMany.mock.calls[0][0]).toMatchObject({
    where: { lastStreamSessionId: "A", lastJoinedAt },
    data: { endedAt, endedReason: "CALL_ENDED", lastStreamSessionId: "B" },
  });
});

it("stamps the end alone when a newer join recorded a session during the lookup", async () => {
  mockUpdateMany
    .mockResolvedValueOnce({ count: 0 })
    .mockResolvedValueOnce({ count: 1 });

  expect(
    await recordMeetingEndedSynchronously("occurrence-o-1", endedAt),
  ).toMatchObject({ kind: "recorded" });

  const endOnly = mockUpdateMany.mock.calls
    .map(([arg]) => arg)
    .find((arg) => arg.data.endedAt && !arg.data.lastStreamSessionId);
  expect(endOnly.data).toEqual({
    endedAt,
    endedReason: "CALL_ENDED",
    isRecording: false,
  });
  expect(endOnly.where).not.toHaveProperty("lastStreamSessionId");
});

it("keeps the looked-up session when another end landed during the lookup but no join did", async () => {
  // The guarded end misses on the end fields; the session write and the end alone then land.
  mockUpdateMany
    .mockResolvedValueOnce({ count: 0 })
    .mockResolvedValue({ count: 1 });

  await recordMeetingEndedSynchronously("occurrence-o-1", endedAt);

  expect(mockUpdateMany).toHaveBeenCalledWith({
    where: {
      id: "m-1",
      streamCallId: "occurrence-o-1",
      lastStreamSessionId: "A",
      lastJoinedAt,
    },
    data: { lastStreamSessionId: "B" },
  });
});

it("answers the room's current call id when its end was not stamped", async () => {
  mockFindUnique.mockResolvedValueOnce({
    id: "m-1",
    streamCallId: "occurrence-o-1",
    endedAt: null,
    endedReason: null,
    lastStreamSessionId: "A",
    lastJoinedAt,
    occurrence: { id: "o-1", startsAt: new Date("2026-11-23T08:00:00Z") },
  });
  // A host reopen moved the room to a new call during the lookup.
  mockFindUnique.mockResolvedValue({
    streamCallId: "occurrence-o-1-r2",
    endedAt: null,
    endedReason: null,
  });
  mockUpdateMany.mockResolvedValue({ count: 0 });

  expect(
    await recordMeetingEndedSynchronously("occurrence-o-1", endedAt),
  ).toEqual({ kind: "already_ended", streamCallId: "occurrence-o-1-r2" });
});
