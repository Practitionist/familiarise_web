/**
 * Tests for Stream Chat channel actions
 * Tests channel creation and management for v9 SDK compatibility
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import {
  createMockPrisma,
  createMockChannelClient,
  createMockChannel,
  createMockLogger,
} from "../fixtures/stream-mocks.vt";

// Create mock instances
const mockPrisma = await vi.hoisted(async () => {
  const { createMockPrisma } = await import("../fixtures/stream-mocks.vt");
  return createMockPrisma();
});
const mockStreamClient = await vi.hoisted(async () => {
  const { createMockChannelClient } =
    await import("../fixtures/stream-mocks.vt");
  return createMockChannelClient();
});
const mockChannel = createMockChannel();
const mockLogger = await vi.hoisted(async () => {
  const { createMockLogger } = await import("../fixtures/stream-mocks.vt");
  return createMockLogger();
});

// Mock dependencies using relative paths
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: mockPrisma,
}));

vi.mock("../../lib/stream-client", () => ({
  getStreamChatClient: vi.fn(() => mockStreamClient),
  withStreamCircuitBreaker: <T>(fn: () => Promise<T>) => fn(),
  StreamUnavailableError: class StreamUnavailableError extends Error {},
  isExpectedStreamError: () => false,
}));

vi.mock("../../lib/stream-logger", () => ({
  streamLogger: mockLogger,
}));

vi.mock("../../actions/stream/chat/user.action", () => ({
  upsertUserToStream: vi.fn().mockResolvedValue({}),
  upsertUsersToStream: vi.fn().mockResolvedValue({ users: {} }),
}));

// #899 — addMemberToChannel is session-gated; mocking auth-server also keeps
// jest away from lib/auth's better-auth ESM imports. Default: privileged.
const mockGetSession = vi.hoisted(() => vi.fn());
vi.mock("../../lib/auth-server", () => ({
  getSession: () => mockGetSession(),
}));

// auth-helpers imports next/server (NextResponse), which needs the fetch
// globals jest's node env lacks — mirror the real one-liner instead.
vi.mock("../../lib/auth-helpers", () => ({
  isPrivileged: (role?: string | null) => role === "ADMIN" || role === "STAFF",
}));

// The DM eligibility gate is exercised against real query shapes in
// __tests__/security/dm-eligibility.test.ts. Here it is stubbed so these tests
// keep asserting what they are about — id derivation and Stream call shape —
// rather than turning into relationship fixtures. Default: permitted.
const mockAssertCanDirectMessage = vi.hoisted(() => vi.fn());
vi.mock("../../lib/stream/dm-eligibility", () => ({
  assertCanDirectMessage: (...args: unknown[]) =>
    mockAssertCanDirectMessage(...args),
}));

const mockRecordOpsAction = vi.hoisted(() => vi.fn());
vi.mock("../../lib/backoffice/ops-action-log", () => ({
  recordOpsAction: (...args: unknown[]) => mockRecordOpsAction(...args),
}));

describe("Channel Actions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAssertCanDirectMessage.mockResolvedValue(undefined);
    mockStreamClient.channel.mockReturnValue(mockChannel);
    mockStreamClient.queryChannels.mockResolvedValue([]);
    mockGetSession.mockResolvedValue({
      user: { id: "staff-user", role: "ADMIN" },
    });
  });

  describe("createChannel", () => {
    it("should create a channel with valid input", async () => {
      const { createChannel } =
        await import("../../actions/stream/chat/channel.action");

      mockChannel.query.mockResolvedValueOnce({
        members: { user1: {}, user2: {} },
      });

      const result = await createChannel({
        channelType: "messaging",
        channelId: "test-channel-123",
        channelName: "Test Channel",
        members: ["user1", "user2"],
        createdById: "user1",
      });

      expect(result.channelId).toBe("test-channel-123");
      expect(mockStreamClient.channel).toHaveBeenCalledWith(
        "messaging",
        "test-channel-123",
        expect.objectContaining({
          name: "Test Channel",
          created_by_id: "user1",
          members: expect.arrayContaining(["user1", "user2"]),
        }),
      );
      expect(mockChannel.create).toHaveBeenCalled();
    });

    // #1270 — the roster travels inside the create() request body and Stream
    // caps that at 100 members, the same ceiling `upsertUsersToStream` already
    // respects. A 150-seat webinar built a valid roster and then had the whole
    // create rejected, so the attendee who triggered it got no chat at all.
    it("caps the create() roster at 100 and adds the rest in chunks", async () => {
      const { createChannel } =
        await import("../../actions/stream/chat/channel.action");

      mockChannel.query.mockResolvedValueOnce({ members: {} });
      const members = Array.from({ length: 249 }, (_, i) => `attendee-${i}`);

      const result = await createChannel({
        channelType: "team",
        channelId: "webinar-sold-out",
        members,
        createdById: "host",
      });

      const createData = mockStreamClient.channel.mock.calls.at(-1)?.[2] as {
        members: string[];
      };
      expect(createData.members).toHaveLength(100);
      // The creator has to be inside the atomic call — Stream needs
      // created_by_id to resolve, and the host is the one channel member the
      // channel cannot function without.
      expect(createData.members[0]).toBe("host");

      const followUps = mockChannel.addMembers.mock.calls.map(
        ([batch]: [string[]]) => batch,
      );
      expect(followUps.map((b: string[]) => b.length)).toEqual([100, 50]);

      // Nobody dropped, nobody duplicated, and the caller still sees everyone.
      expect([...createData.members, ...followUps.flat()]).toEqual([
        "host",
        ...members,
      ]);
      expect(result.members).toHaveLength(250);
    });

    it("adds no follow-up request for an ordinary two-person channel", async () => {
      const { createChannel } =
        await import("../../actions/stream/chat/channel.action");

      mockChannel.query.mockResolvedValueOnce({ members: {} });

      await createChannel({
        channelType: "messaging",
        channelId: "dm-a-b",
        members: ["a", "b"],
        createdById: "a",
      });

      // Chunking must not cost a second round trip on the shape almost every
      // channel actually has.
      expect(mockChannel.addMembers).not.toHaveBeenCalled();
    });

    it("still backfills the roster after losing a create race", async () => {
      const { createChannel } =
        await import("../../actions/stream/chat/channel.action");

      mockChannel.query.mockResolvedValueOnce({ members: {} });
      mockChannel.create.mockRejectedValueOnce(
        new Error('GetOrCreateChannel failed: "channel already exists"'),
      );

      await createChannel({
        channelType: "team",
        channelId: "webinar-raced",
        members: Array.from({ length: 149 }, (_, i) => `attendee-${i}`),
        createdById: "host",
      });

      // The winner created the same channel from the same roster, so the same
      // remainder is owed either way and addMembers is idempotent.
      expect(mockChannel.addMembers).toHaveBeenCalledTimes(1);
      expect(mockChannel.addMembers.mock.calls[0][0]).toHaveLength(50);
    });

    it("should deduplicate members list", async () => {
      const { createChannel } =
        await import("../../actions/stream/chat/channel.action");

      mockChannel.query.mockResolvedValueOnce({ members: { user1: {} } });

      await createChannel({
        channelType: "team",
        channelId: "dedup-test",
        members: ["user1", "user1", "user1"],
        createdById: "user1",
      });

      expect(mockStreamClient.channel).toHaveBeenCalledWith(
        "team",
        "dedup-test",
        expect.objectContaining({
          members: ["user1"],
        }),
      );
    });

    it("should ensure creator is always in members list", async () => {
      const { createChannel } =
        await import("../../actions/stream/chat/channel.action");

      mockChannel.query.mockResolvedValueOnce({
        members: { creator: {}, other: {} },
      });

      await createChannel({
        channelType: "messaging",
        channelId: "creator-test",
        members: ["other"],
        createdById: "creator",
      });

      expect(mockStreamClient.channel).toHaveBeenCalledWith(
        "messaging",
        "creator-test",
        expect.objectContaining({
          members: expect.arrayContaining(["creator", "other"]),
        }),
      );
    });

    it.each([
      [
        "plain already-exists message",
        new Error('GetOrCreateChannel failed: "channel already exists"'),
      ],
      [
        "message with unrelated numeric code",
        Object.assign(new Error("channel already exists"), { code: 4 }),
      ],
    ])(
      "adopts an existing channel on duplicate rejection (%s)",
      async (_label, duplicateError) => {
        const { createChannel } =
          await import("../../actions/stream/chat/channel.action");

        mockChannel.create.mockRejectedValueOnce(duplicateError);

        // team type so the post-create path includes the host moderator grant.
        const result = await createChannel({
          channelType: "team",
          channelId: "race-loser",
          members: ["user1"],
          createdById: "user1",
        });

        // Adopted, not failed: same id handed back, no raw payload, and the
        // normal post-create path still ran (moderator grant + cache stamp).
        expect(result.channelId).toBe("race-loser");
        expect(result.channelData).toBeNull();
        expect(mockChannel.assignRoles).toHaveBeenCalled();
      },
    );

    it("rethrows Not Allowed (code 17) failures instead of adopting", async () => {
      // Stream's error table defines 17 as Not Allowed / HTTP 403 — a
      // permission failure, never a duplicate. The predicate must not swallow
      // it into the adopt path or creation would be skipped silently.
      const forbidden = Object.assign(new Error("Not Allowed"), { code: 17 });
      mockChannel.create.mockRejectedValueOnce(forbidden);

      const { createChannel } =
        await import("../../actions/stream/chat/channel.action");

      await expect(
        createChannel({
          channelType: "messaging",
          channelId: "forbidden-channel",
          members: ["user1"],
          createdById: "user1",
        }),
      ).rejects.toThrow("Not Allowed");
    });

    it("rethrows non-duplicate create failures", async () => {
      const { createChannel } =
        await import("../../actions/stream/chat/channel.action");

      mockChannel.create.mockRejectedValueOnce(new Error("Stream 500"));

      await expect(
        createChannel({
          channelType: "messaging",
          channelId: "real-failure",
          members: ["user1"],
          createdById: "user1",
        }),
      ).rejects.toThrow("Stream 500");
    });

    it("should reject invalid channel type", async () => {
      const { createChannel } =
        await import("../../actions/stream/chat/channel.action");

      await expect(
        createChannel({
          channelType: "invalid" as "messaging" | "team",
          channelId: "test",
          members: ["user1"],
          createdById: "user1",
        }),
      ).rejects.toThrow();
    });

    it("should reject empty channel ID", async () => {
      const { createChannel } =
        await import("../../actions/stream/chat/channel.action");

      await expect(
        createChannel({
          channelType: "messaging",
          channelId: "",
          members: ["user1"],
          createdById: "user1",
        }),
      ).rejects.toThrow();
    });

    it("should reject empty members array", async () => {
      const { createChannel } =
        await import("../../actions/stream/chat/channel.action");

      await expect(
        createChannel({
          channelType: "messaging",
          channelId: "test",
          members: [],
          createdById: "user1",
        }),
      ).rejects.toThrow();
    });
  });

  describe("addMemberToChannel", () => {
    it("should add member to existing channel", async () => {
      const { addMemberToChannel } =
        await import("../../actions/stream/chat/member.action");

      const result = await addMemberToChannel(
        "consultation-123",
        "new-user-id",
      );

      expect(result.success).toBe(true);
      expect(mockChannel.addMembers).toHaveBeenCalledWith(["new-user-id"]);
    });

    it("should infer messaging type for consultation channels", async () => {
      const { addMemberToChannel } =
        await import("../../actions/stream/chat/member.action");

      await addMemberToChannel("consultation-abc", "user123");

      expect(mockStreamClient.channel).toHaveBeenCalledWith(
        "messaging",
        "consultation-abc",
      );
    });

    it("should infer messaging type for subscription channels", async () => {
      const { addMemberToChannel } =
        await import("../../actions/stream/chat/member.action");

      await addMemberToChannel("subscription-xyz", "user456");

      expect(mockStreamClient.channel).toHaveBeenCalledWith(
        "messaging",
        "subscription-xyz",
      );
    });

    it("refuses a non-staff manual add to a Postgres-derived channel", async () => {
      mockGetSession.mockResolvedValueOnce({
        user: { id: "host-user", role: "CONSULTANT" },
      });
      const { addMemberToChannel } =
        await import("../../actions/stream/chat/member.action");

      const result = await addMemberToChannel("webinar-123", "stranger");

      expect(result).toMatchObject({
        success: false,
        refusal: { code: "DERIVED_CHANNEL_MEMBERSHIP" },
      });
      expect(mockChannel.addMembers).not.toHaveBeenCalled();
    });

    it("refuses staff too on a managed channel, before any Stream call or audit", async () => {
      const { addMemberToChannel } =
        await import("../../actions/stream/chat/member.action");

      const result = await addMemberToChannel("webinar-123", "stranger");

      expect(result).toMatchObject({
        success: false,
        refusal: { code: "DERIVED_CHANNEL_MEMBERSHIP" },
      });
      expect(mockStreamClient.channel).not.toHaveBeenCalled();
      expect(mockChannel.create).not.toHaveBeenCalled();
      expect(mockChannel.addMembers).not.toHaveBeenCalled();
      expect(mockRecordOpsAction).not.toHaveBeenCalled();
    });

    it("should infer team type for other channels", async () => {
      const { addMemberToChannel } =
        await import("../../actions/stream/chat/member.action");

      await addMemberToChannel("staff-room-123", "user789");

      expect(mockStreamClient.channel).toHaveBeenCalledWith(
        "team",
        "staff-room-123",
      );
    });

    it("should reject invalid inputs", async () => {
      const { addMemberToChannel } =
        await import("../../actions/stream/chat/member.action");

      await expect(addMemberToChannel("", "user")).rejects.toThrow();
      await expect(addMemberToChannel("channel", "")).rejects.toThrow();
    });

    // #899 — server-side Stream calls bypass Stream's permission system, so
    // the app-layer guard is the only gate.
    it("should reject unauthenticated callers", async () => {
      mockGetSession.mockResolvedValueOnce(null);

      const { addMemberToChannel } =
        await import("../../actions/stream/chat/member.action");

      await expect(
        addMemberToChannel("consultation-123", "new-user-id"),
      ).rejects.toThrow("Unauthorized");
      expect(mockChannel.addMembers).not.toHaveBeenCalled();
    });

    it("should reject a non-privileged caller who is not the creator", async () => {
      mockGetSession.mockResolvedValueOnce({
        user: { id: "random-user", role: "LEARNER" },
      });
      // mockReset flushes unconsumed query Onces leaked from earlier tests
      // (clearAllMocks doesn't), which would otherwise shift this value
      mockChannel.query.mockReset();
      mockChannel.query.mockResolvedValue({
        channel: { created_by: { id: "someone-else" } },
      });

      const { addMemberToChannel } =
        await import("../../actions/stream/chat/member.action");

      await expect(
        addMemberToChannel("consultation-123", "new-user-id"),
      ).rejects.toThrow("Forbidden");
      expect(mockChannel.addMembers).not.toHaveBeenCalled();
      expect(mockChannel.create).not.toHaveBeenCalled();
    });

    it("should allow the channel creator without lazy channel creation", async () => {
      mockGetSession.mockResolvedValueOnce({
        user: { id: "creator-user", role: "CONSULTANT" },
      });
      mockChannel.query.mockReset();
      mockChannel.query.mockResolvedValue({
        channel: { created_by: { id: "creator-user" } },
      });

      const { addMemberToChannel } =
        await import("../../actions/stream/chat/member.action");

      const result = await addMemberToChannel(
        "consultation-123",
        "new-user-id",
      );

      expect(result.success).toBe(true);
      expect(mockChannel.addMembers).toHaveBeenCalledWith(["new-user-id"]);
      expect(mockChannel.create).not.toHaveBeenCalled();
    });
  });
});

describe("addMemberToChannel error handling", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockStreamClient.channel.mockReturnValue(mockChannel);
    mockGetSession.mockResolvedValue({
      user: { id: "staff-user", role: "ADMIN" },
    });
  });

  it("should throw error when addMembers fails", async () => {
    mockChannel.addMembers.mockRejectedValueOnce(new Error("API error"));

    const { addMemberToChannel } =
      await import("../../actions/stream/chat/member.action");

    await expect(
      addMemberToChannel("test-channel", "user-123"),
    ).rejects.toThrow("API error");

    expect(mockLogger.error).toHaveBeenCalledWith(
      "Failed to add member to channel",
      expect.any(Error),
      expect.objectContaining({
        channelId: "test-channel",
        userId: "user-123",
      }),
    );
  });
});

describe("droppedIds filtering and collaborator channel sync", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockStreamClient.channel.mockReturnValue(mockChannel);
    mockStreamClient.queryChannels.mockResolvedValue([]);
    mockGetSession.mockResolvedValue({
      user: { id: "staff-user", role: "ADMIN" },
    });
  });

  it("excludes soft-deleted users (droppedIds) from createChannel roster", async () => {
    const { upsertUsersToStream } =
      await import("../../actions/stream/chat/user.action");
    (upsertUsersToStream as Mock).mockResolvedValueOnce({
      users: { host: {}, active1: {} },
      droppedIds: ["ghost-user"],
    });

    const { createChannel } =
      await import("../../actions/stream/chat/channel.action");

    mockChannel.query.mockResolvedValueOnce({ members: {} });

    const result = await createChannel({
      channelType: "team",
      channelId: "webinar-clean-roster",
      members: ["active1", "ghost-user"],
      createdById: "host",
    });

    expect(result.members).toEqual(["host", "active1"]);
    expect(mockStreamClient.channel).toHaveBeenCalledWith(
      "team",
      "webinar-clean-roster",
      expect.objectContaining({
        members: ["host", "active1"],
      }),
    );
  });

  it("enables cooldown: 3 on team channels with >= 100 synced members and omits it below 100", async () => {
    const { createChannel } =
      await import("../../actions/stream/chat/channel.action");

    mockChannel.query.mockResolvedValue({ members: {} });

    await createChannel({
      channelType: "team",
      channelId: "webinar-99",
      members: Array.from({ length: 98 }, (_, i) => `user-${i}`),
      createdById: "host",
    });

    const smallPayload = mockStreamClient.channel.mock.calls.at(-1)?.[2] as {
      cooldown?: number;
    };
    expect(smallPayload.cooldown).toBeUndefined();

    await createChannel({
      channelType: "team",
      channelId: "webinar-100",
      members: Array.from({ length: 99 }, (_, i) => `user-${i}`),
      createdById: "host",
    });

    const largePayload = mockStreamClient.channel.mock.calls.at(-1)?.[2] as {
      cooldown?: number;
    };
    expect(largePayload.cooldown).toBe(3);
  });
});
