/** @vitest-environment node */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const mockMeetingFindMany = vi.hoisted(() => vi.fn());
const mockMeetingUpdateMany = vi.hoisted(() => vi.fn());
const mockCallGet = vi.hoisted(() => vi.fn());
let mockCheckpoint: string | null = vi.hoisted(() => null);

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    meeting: {
      findMany: (...a: unknown[]) => mockMeetingFindMany(...a),
      updateMany: (...a: unknown[]) => mockMeetingUpdateMany(...a),
    },
  },
}));
vi.mock("../../lib/cron/with-cron-lock", () => ({
  withCronLock: async (
    _name: string,
    _options: unknown,
    run: () => Promise<{ checkpoint: string | null }>,
  ) => {
    const result = await run();
    mockCheckpoint = result.checkpoint;
    return result;
  },
  readJobCheckpoint: async () => mockCheckpoint,
}));
vi.mock("../../lib/observability/run-failures", () => ({
  createRunFailureReporter: () => ({ add: vi.fn(), flush: vi.fn() }),
}));
vi.mock("../../lib/stream-client", () => ({
  isStreamConfigured: vi.fn(() => true),
  isExpectedStreamError: (error: unknown) =>
    error instanceof Error && error.message === "confirmed missing call",
  withStreamCircuitBreaker: (fn: () => unknown) => fn(),
  getStreamVideoClient: () => ({
    video: { call: () => ({ get: (...a: unknown[]) => mockCallGet(...a) }) },
  }),
}));
import {
  BATCH_SIZE,
  reconcileOrphanedSessions,
} from "../../lib/meetings/reconcile-orphaned-sessions";

const endedAt = new Date("2026-10-01T11:02:00Z");
const meeting = (id: string) => ({
  id,
  streamCallId: `call-${id}`,
  extendedSeconds: 0,
  lastStreamSessionId: "s-early",
  lastJoinedAt: null,
  occurrence: { endsAt: new Date("2026-10-01T11:00:00Z") },
});
beforeEach(() => {
  vi.clearAllMocks();
  mockCheckpoint = null;
  mockMeetingFindMany.mockReset();
  mockCallGet.mockResolvedValue({ call: { ended_at: endedAt.toISOString() } });
  mockMeetingUpdateMany.mockResolvedValue({ count: 1 });
});
afterEach(() => {
  vi.useRealTimers();
});

it("closes the room on the call id it asked Stream about, and nothing else", async () => {
  mockMeetingFindMany.mockResolvedValueOnce([meeting("a")]);
  const result = await reconcileOrphanedSessions();
  expect(mockMeetingFindMany).toHaveBeenCalledWith(
    expect.objectContaining({ take: BATCH_SIZE, orderBy: { id: "asc" } }),
  );
  // The close holds only while the room still has the session and join it read before asking Stream.
  expect(mockMeetingUpdateMany).toHaveBeenCalledWith({
    where: {
      id: "a",
      streamCallId: "call-a",
      endedAt: null,
      lastStreamSessionId: "s-early",
      lastJoinedAt: null,
    },
    data: { endedAt, endedReason: "RECONCILED" },
  });
  expect(result).toMatchObject({
    reconciled: 1,
    checkpoint: null,
    hasMore: false,
  });
});

it("records the session Stream names on the call with the end it reconciles", async () => {
  mockMeetingFindMany.mockResolvedValueOnce([meeting("a")]);
  mockCallGet.mockResolvedValueOnce({
    call: { session: { id: "s-late", ended_at: endedAt.toISOString() } },
  });
  await reconcileOrphanedSessions();
  expect(mockMeetingUpdateMany).toHaveBeenCalledTimes(1);
  expect(mockMeetingUpdateMany).toHaveBeenCalledWith({
    where: {
      id: "a",
      streamCallId: "call-a",
      endedAt: null,
      lastStreamSessionId: "s-early",
      lastJoinedAt: null,
    },
    data: {
      endedAt,
      endedReason: "RECONCILED",
      lastStreamSessionId: "s-late",
    },
  });
});

it("leaves the room open when a join landed during the lookup, for the next run to recheck", async () => {
  mockMeetingFindMany.mockResolvedValueOnce([meeting("a")]);
  // An idle session Stream still runs: no participants, no end.
  mockCallGet.mockResolvedValueOnce({
    call: { session: { id: "s-live", participants: [] } },
  });
  mockMeetingUpdateMany.mockResolvedValueOnce({ count: 0 });
  await reconcileOrphanedSessions();
  expect(mockMeetingUpdateMany).toHaveBeenCalledTimes(1);
});

it("persists rotation past an unchanged active head and reaches the tail on the next invocation", async () => {
  const head = Array.from({ length: BATCH_SIZE }, (_, i) => meeting(`a${i}`));
  mockMeetingFindMany
    .mockResolvedValueOnce(head)
    .mockResolvedValueOnce([meeting("tail")]);
  mockCallGet.mockImplementation(async () =>
    mockCallGet.mock.calls.length <= BATCH_SIZE
      ? {
          call: {
            ended_at: null,
            session: { participants: [{ user_id: "host" }] },
          },
        }
      : { call: { ended_at: endedAt.toISOString() } },
  );
  const first = await reconcileOrphanedSessions();
  const second = await reconcileOrphanedSessions();
  expect(first).toMatchObject({
    checkpoint: head.at(-1)?.id,
    hasMore: true,
    reconciled: 0,
  });
  expect(mockMeetingFindMany).toHaveBeenNthCalledWith(
    2,
    expect.objectContaining({
      where: expect.objectContaining({ id: { gt: head.at(-1)?.id } }),
      take: BATCH_SIZE,
    }),
  );
  expect(second).toMatchObject({ reconciled: 1, checkpoint: null });
});

it("wraps even if the checkpoint row was deleted and advances past a failed provider read", async () => {
  mockCheckpoint = "removed-row";
  mockMeetingFindMany
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce(
      Array.from({ length: BATCH_SIZE }, (_, i) => meeting(`a${i}`)),
    );
  mockCallGet.mockRejectedValueOnce(new Error("provider unavailable"));
  const result = await reconcileOrphanedSessions();
  expect(mockMeetingFindMany).toHaveBeenNthCalledWith(
    2,
    expect.objectContaining({
      where: {
        endedAt: null,
        occurrence: { endsAt: { lt: expect.any(Date) } },
      },
    }),
  );
  expect(result).toMatchObject({ success: false, errors: 1, checkpoint: "a4" });
});

it("stops admitting reads after its short start budget without checkpointing an unstarted row", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-10-25T00:00:00Z"));
  mockMeetingFindMany.mockResolvedValueOnce([meeting("a"), meeting("b")]);
  mockCallGet.mockImplementationOnce(async () => {
    vi.setSystemTime(new Date(Date.now() + 7_000));
    return { call: { ended_at: endedAt.toISOString() } };
  });
  const result = await reconcileOrphanedSessions();
  expect(mockCallGet).toHaveBeenCalledTimes(1);
  expect(result).toMatchObject({
    processed: 1,
    checkpoint: "a",
    hasMore: true,
  });
});

it("skips an extended live room whose room end has not passed", async () => {
  mockMeetingFindMany.mockResolvedValueOnce([
    {
      ...meeting("extended"),
      occurrence: { endsAt: new Date(Date.now() - 2 * 60 * 60 * 1000) },
      extendedSeconds: 2 * 60 * 60,
    },
    meeting("lost"),
  ]);
  const result = await reconcileOrphanedSessions();
  expect(result.processed).toBe(1);
  expect(mockCallGet).toHaveBeenCalledTimes(1);
});
