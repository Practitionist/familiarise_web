/**
 * Tests for Stream Chat user actions
 * Tests user upsert and search functionality for v9 SDK compatibility
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { StreamChat } from "stream-chat";
// Create mock instances
const mockPrisma = await vi.hoisted(async () => {
  const { createMockPrisma } = await import("../fixtures/stream-mocks");
  return createMockPrisma();
});
const mockStreamClient = await vi.hoisted(async () => {
  const { createMockUserClient } = await import("../fixtures/stream-mocks");
  return createMockUserClient();
});
const mockLogger = await vi.hoisted(async () => {
  const { createMockLogger } = await import("../fixtures/stream-mocks");
  return createMockLogger();
});
const mockUserCache = await vi.hoisted(async () => {
  const { createMockUserCache } = await import("../fixtures/stream-mocks");
  return createMockUserCache();
});
const mockRoleMapper = await vi.hoisted(async () => {
  const { createMockRoleMapper } = await import("../fixtures/stream-mocks");
  return createMockRoleMapper();
});

// Mock dependencies using relative paths
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: mockPrisma,
}));

vi.mock("../../lib/stream-client", () => ({
  getStreamChatClient: vi.fn(() => mockStreamClient),
  // #473 — pass-through breaker (closed-state behaviour) so the upsert
  // assertions exercise the real Stream client mock unchanged.
  withStreamCircuitBreaker: vi.fn((op: () => unknown) => op()),
  StreamUnavailableError: class StreamUnavailableError extends Error {},
  // Mirrors the real predicate: Stream's "no such user" shape (code 16 / 404).
  isExpectedStreamError: (error: unknown) =>
    error instanceof Error &&
    ((error as { code?: number }).code === 16 ||
      (error as { status?: number }).status === 404),
}));

vi.mock("@sentry/core", async () => await import("@sentry/nextjs"));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

vi.mock("../../lib/stream-logger", () => ({
  streamLogger: mockLogger,
}));

vi.mock("../../lib/stream-cache", () => mockUserCache);

// searchUsersWithRelationships is session-scoped; identity comes from the
// mocked session ("current-user"), not from a client-supplied parameter.
const mockGetSession = vi.hoisted(() => vi.fn());
vi.mock("../../lib/auth-server", () => ({
  getSession: () => mockGetSession(),
}));

vi.mock("../../lib/user", () => mockRoleMapper);

describe("User Actions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockStreamClient.upsertUser.mockReset();
    mockStreamClient.upsertUsers.mockReset();
    mockUserCache.isUserSynced.mockReturnValue(false);
    mockGetSession.mockResolvedValue({
      user: { id: "current-user", role: "ADMIN" },
    });
  });

  describe("upsertUserToStream", () => {
    it("should upsert a user to Stream Chat", async () => {
      const mockUser = {
        id: "user-123",
        name: "Test User",
        email: "test@example.com",
        image: "https://example.com/avatar.jpg",
        role: "EXPERT",
      };

      mockUserCache.isUserSynced.mockReturnValue(false);
      mockPrisma.user.findUnique.mockResolvedValue(mockUser);
      mockStreamClient.upsertUser.mockResolvedValue({
        users: { [mockUser.id]: mockUser },
      });

      const { upsertUserToStream } =
        await import("../../actions/stream/chat/user.action");

      await upsertUserToStream("user-123");

      expect(mockPrisma.user.findUnique).toHaveBeenCalledWith({
        where: { id: "user-123" },
        select: {
          id: true,
          name: true,
          image: true,
          role: true,
        },
      });

      // Exact payload: Stream shows these fields to channel co-members, so no email.
      expect(mockStreamClient.upsertUser).toHaveBeenCalledWith({
        id: "user-123",
        name: "Test User",
        image: "https://example.com/avatar.jpg",
        role: "user",
      });

      expect(mockUserCache.markUserSynced).toHaveBeenCalledWith("user-123");
    });

    it("should skip upsert if user is recently synced", async () => {
      mockUserCache.isUserSynced.mockReturnValue(true);

      const { upsertUserToStream } =
        await import("../../actions/stream/chat/user.action");

      const result = await upsertUserToStream("user-123");

      expect(result).toBeNull();
      expect(mockStreamClient.upsertUser).not.toHaveBeenCalled();
    });

    it("should throw error for non-existent user", async () => {
      mockUserCache.isUserSynced.mockReturnValue(false);
      mockPrisma.user.findUnique.mockResolvedValue(null);

      const { upsertUserToStream } =
        await import("../../actions/stream/chat/user.action");

      await expect(upsertUserToStream("nonexistent")).rejects.toThrow(
        "User not found: nonexistent",
      );
    });

    it("returns a refusal for a deactivated account instead of throwing — an account state, not an outage", async () => {
      mockUserCache.isUserSynced.mockReturnValue(false);
      mockPrisma.user.findUnique.mockResolvedValue({
        id: "user-deact",
        name: "Deactivated",
        email: "d@example.com",
        image: null,
        role: "EXPERT",
      });
      const deactivated = Object.assign(
        new Error(
          'StreamChat error code 16: UpdateUsers failed with error: "user user-deact was deactivated"',
        ),
        { code: 16, status: 404 },
      );
      mockStreamClient.upsertUser.mockRejectedValue(deactivated);
      const Sentry = await import("@sentry/nextjs");

      const { upsertUserToStream } =
        await import("../../actions/stream/chat/user.action");

      // Returned, not thrown: a thrown server-action error is auto-captured.
      await expect(upsertUserToStream("user-deact")).resolves.toEqual({
        refused: "account-disabled",
      });
      expect(Sentry.captureException).not.toHaveBeenCalled();
      expect(mockLogger.error).not.toHaveBeenCalled();
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining("deactivated or missing"),
        expect.objectContaining({ userId: "user-deact" }),
      );
      expect(mockUserCache.markUserSynced).not.toHaveBeenCalled();
    });

    it("returns a consent refusal instead of throwing, so the page can offer to grant it", async () => {
      mockPrisma.user.findUnique.mockResolvedValue({
        id: "user-no-consent",
        name: "No Consent",
        image: null,
        role: "EXPERT",
      });
      const dpdp = await import("../../lib/compliance/dpdp");
      const consent = vi.spyOn(dpdp, "checkConsent").mockResolvedValue(false);
      const Sentry = await import("@sentry/nextjs");
      const { upsertUserToStream } =
        await import("../../actions/stream/chat/user.action");

      await expect(upsertUserToStream("user-no-consent")).resolves.toEqual({
        refused: "consent",
      });
      expect(mockStreamClient.upsertUser).not.toHaveBeenCalled();
      expect(mockUserCache.markUserSynced).not.toHaveBeenCalled();
      expect(Sentry.captureException).not.toHaveBeenCalled();
      consent.mockRestore();
    });

    it("should use user ID as name fallback", async () => {
      const mockUser = {
        id: "user-456",
        name: null,
        email: "noname@example.com",
        image: null,
        role: "LEARNER",
      };

      mockUserCache.isUserSynced.mockReturnValue(false);
      mockPrisma.user.findUnique.mockResolvedValue(mockUser);
      mockStreamClient.upsertUser.mockResolvedValue({ users: {} });

      const { upsertUserToStream } =
        await import("../../actions/stream/chat/user.action");

      await upsertUserToStream("user-456");

      expect(mockStreamClient.upsertUser).toHaveBeenCalledWith({
        id: "user-456",
        name: "user-456",
        role: "user",
      });
    });

    it("should reject empty user ID", async () => {
      const { upsertUserToStream } =
        await import("../../actions/stream/chat/user.action");

      await expect(upsertUserToStream("")).rejects.toThrow();
    });
  });

  describe("upsertUsersToStream", () => {
    it("should batch upsert multiple users", async () => {
      const mockUsers = [
        {
          id: "user-1",
          name: "User 1",
          email: "u1@test.com",
          image: null,
          role: "EXPERT",
        },
        {
          id: "user-2",
          name: "User 2",
          email: "u2@test.com",
          image: null,
          role: "LEARNER",
        },
      ];

      mockUserCache.isUserSynced.mockReturnValue(false);
      mockPrisma.user.findMany.mockResolvedValue(mockUsers);
      mockStreamClient.upsertUsers.mockResolvedValue({ users: {} });

      const { upsertUsersToStream } =
        await import("../../actions/stream/chat/user.action");

      await upsertUsersToStream(["user-1", "user-2"]);

      expect(mockPrisma.user.findMany).toHaveBeenCalledWith({
        where: { id: { in: ["user-1", "user-2"] } },
        select: {
          id: true,
          name: true,
          image: true,
          role: true,
        },
      });

      expect(mockStreamClient.upsertUsers).toHaveBeenCalledWith([
        { id: "user-1", name: "User 1", role: "user" },
        { id: "user-2", name: "User 2", role: "user" },
      ]);

      expect(mockUserCache.markUserSynced).toHaveBeenCalledTimes(2);
    });

    it("should skip already synced users", async () => {
      mockUserCache.isUserSynced.mockReturnValue(true);

      const { upsertUsersToStream } =
        await import("../../actions/stream/chat/user.action");

      const result = await upsertUsersToStream(["user-1", "user-2"]);

      expect(result).toEqual({ users: {}, droppedIds: [] });
      expect(mockStreamClient.upsertUsers).not.toHaveBeenCalled();
    });

    it("should reject empty users array", async () => {
      const { upsertUsersToStream } =
        await import("../../actions/stream/chat/user.action");

      await expect(upsertUsersToStream([])).rejects.toThrow();
    });
  });

  describe("upsertUsersToStream error paths", () => {
    it("should return empty result when no users found for unsynced IDs", async () => {
      mockUserCache.isUserSynced.mockReturnValue(false);
      mockPrisma.user.findMany.mockResolvedValue([]);

      const { upsertUsersToStream } =
        await import("../../actions/stream/chat/user.action");

      const result = await upsertUsersToStream([
        "nonexistent-1",
        "nonexistent-2",
      ]);

      // The unknown ids are reported back so a roster builder can leave them out (#1580).
      expect(result).toEqual({
        users: {},
        droppedIds: ["nonexistent-1", "nonexistent-2"],
      });
      expect(mockStreamClient.upsertUsers).not.toHaveBeenCalled();
      expect(mockLogger.warn).toHaveBeenCalledWith(
        "No users found for batch upsert",
        expect.objectContaining({
          requestedIds: ["nonexistent-1", "nonexistent-2"],
        }),
      );
    });

    it("should throw and log error when Stream API fails", async () => {
      mockUserCache.isUserSynced.mockReturnValue(false);
      mockPrisma.user.findMany.mockResolvedValue([
        {
          id: "user-1",
          name: "User 1",
          email: "u1@test.com",
          image: null,
          role: "EXPERT",
        },
      ]);
      mockStreamClient.upsertUsers.mockRejectedValue(
        new Error("Stream API error"),
      );

      const { upsertUsersToStream } =
        await import("../../actions/stream/chat/user.action");

      await expect(upsertUsersToStream(["user-1"])).rejects.toThrow(
        "Stream API error",
      );
      expect(mockLogger.error).toHaveBeenCalledWith(
        "Failed to batch upsert users to Stream",
        expect.any(Error),
        expect.objectContaining({ userCount: 1 }),
      );
    });
  });

  describe("a batch holding an account Stream has deleted or deactivated", () => {
    /** Built by the SDK itself from Stream's error body. */
    const refusal = (id: string, state: "deleted" | "deactivated") => {
      const sdk = new StreamChat("key");
      return sdk.errorFromResponse({
        status: 404,
        data: {
          code: 16,
          message: `UpdateUsers failed with error: "user ${id} was ${state}"`,
        },
      } as Parameters<typeof sdk.errorFromResponse>[0]);
    };
    const upsert = async (failures: { add: Mock; flush: Mock }) => {
      mockPrisma.user.findMany.mockResolvedValue(
        ["user-1", "user-gone", "user-banned"].map((id) => ({
          id,
          name: id,
          image: null,
          role: "LEARNER",
        })),
      );
      const { upsertUsersToStream } =
        await import("../../actions/stream/chat/user.action");
      return upsertUsersToStream(["user-1", "user-gone", "user-banned"], {
        serverTrusted: Symbol.for("familiarise.stream.serverTrusted"),
        failures,
      });
    };
    const sentIds = () =>
      mockStreamClient.upsertUsers.mock.calls.map(([users]) =>
        (users as Array<{ id: string }>).map((u) => u.id),
      );

    it("syncs everyone else, names the refused in droppedIds and reports them under one op", async () => {
      mockStreamClient.upsertUsers
        .mockRejectedValueOnce(refusal("user-gone", "deleted"))
        .mockRejectedValueOnce(refusal("user-banned", "deactivated"))
        .mockResolvedValue({ users: {} });
      const failures = { add: vi.fn(), flush: vi.fn() };

      const result = await upsert(failures);

      expect(result.droppedIds).toEqual(["user-gone", "user-banned"]);
      expect(sentIds().at(-1)).toEqual(["user-1"]);
      expect(mockUserCache.markUserSynced.mock.calls).toEqual([["user-1"]]);
      expect(new Set(failures.add.mock.calls.map(([op]) => op))).toEqual(
        new Set(["stream-upsert-account-refused"]),
      );
    });

    it.each([
      ["another Stream failure", new Error("Stream 500")],
      ["a refusal naming nobody in the batch", refusal("stranger", "deleted")],
    ])("still throws on %s", async (_case, failure) => {
      mockStreamClient.upsertUsers
        .mockRejectedValueOnce(refusal("user-gone", "deleted"))
        .mockRejectedValue(failure);

      await expect(upsert({ add: vi.fn(), flush: vi.fn() })).rejects.toBe(
        failure,
      );
      expect(mockUserCache.markUserSynced).not.toHaveBeenCalled();
    });
  });

  it("leaves a server sweep's failure to its run reporter, not a Sentry event per call", async () => {
    mockPrisma.user.findMany.mockResolvedValue([
      { id: "user-1", name: "User 1", image: null, role: "EXPERT" },
    ]);
    mockStreamClient.upsertUsers.mockRejectedValue(new Error("Stream 500"));
    const failures = { add: vi.fn(), flush: vi.fn() };
    const { upsertUsersToStream } =
      await import("../../actions/stream/chat/user.action");
    const { withStreamCircuitBreaker } =
      await import("../../lib/stream-client");
    const Sentry = await import("@sentry/nextjs");

    await expect(
      upsertUsersToStream(["user-1"], {
        serverTrusted: Symbol.for("familiarise.stream.serverTrusted"),
        failures,
      }),
    ).rejects.toThrow("Stream 500");

    expect(withStreamCircuitBreaker).toHaveBeenCalledWith(
      expect.any(Function),
      expect.any(Function),
      failures,
    );
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  describe("searchUsersWithRelationships", () => {
    it("should search users and include relationship status", async () => {
      const mockUsers = [
        {
          id: "user-1",
          name: "Alice",
          email: "alice@test.com",
          image: null,
          role: "EXPERT",
          expertProfileId: "cp-1",
          learnerProfileId: null,
          expertProfile: { id: "cp-1" },
          learnerProfile: null,
        },
        {
          id: "user-2",
          name: "Bob",
          email: "bob@test.com",
          image: null,
          role: "LEARNER",
          expertProfileId: null,
          learnerProfileId: "ce-1",
          expertProfile: null,
          learnerProfile: { id: "ce-1" },
        },
      ];

      mockPrisma.user.findUnique.mockResolvedValue({
        expertProfileId: "cp-current",
        learnerProfileId: null,
        expertProfile: { id: "cp-current" },
        learnerProfile: null,
      });
      mockPrisma.user.findMany.mockResolvedValueOnce(mockUsers);
      // Mock batched relationship queries (findMany + .then())
      mockPrisma.consultation.findMany.mockResolvedValue([]);
      mockPrisma.mentorship.findMany.mockResolvedValue([]);
      mockPrisma.appointmentOccurrence.findMany.mockResolvedValue([]);

      const { searchUsersWithRelationships } =
        await import("../../actions/stream/chat/user.action");

      const results = await searchUsersWithRelationships("test");

      // Filtered, not ranked. Both matches are unrelated to the caller, so
      // neither is returned — previously both came back with
      // `hasRelationship: false`, which made this endpoint a directory of the
      // whole user base behind a two-character query.
      expect(results).toHaveLength(0);
    });

    it("should exclude current user from results", async () => {
      mockPrisma.user.findMany.mockResolvedValueOnce([]);

      const { searchUsersWithRelationships } =
        await import("../../actions/stream/chat/user.action");

      await searchUsersWithRelationships("test");

      expect(mockPrisma.user.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            AND: expect.arrayContaining([{ id: { not: "current-user" } }]),
          }),
        }),
      );
    });

    it("should sort by relationship status (connected first)", async () => {
      const mockUsers = [
        {
          id: "user-no-rel",
          name: "Zara",
          email: "zara@test.com",
          image: null,
          role: "LEARNER",
          expertProfileId: null,
          learnerProfileId: "ce-1",
          expertProfile: null,
          learnerProfile: { id: "ce-1" },
        },
        {
          id: "user-with-rel",
          name: "Adam",
          email: "adam@test.com",
          image: null,
          role: "EXPERT",
          expertProfileId: "cp-1",
          learnerProfileId: null,
          expertProfile: { id: "cp-1" },
          learnerProfile: null,
        },
      ];

      mockPrisma.user.findUnique.mockResolvedValue({
        expertProfileId: "cp-current",
        learnerProfileId: "ce-current",
        expertProfile: { id: "cp-current" },
        learnerProfile: { id: "ce-current" },
      });
      mockPrisma.user.findMany.mockResolvedValueOnce(mockUsers);
      // Batched consultation query returns a match for user-with-rel (expert cp-1)
      mockPrisma.consultation.findMany.mockResolvedValue([
        {
          consultationPlan: {
            expertProfile: { user: { id: "user-with-rel" } },
          },
        },
      ]);
      mockPrisma.mentorship.findMany.mockResolvedValue([]);
      mockPrisma.appointmentOccurrence.findMany.mockResolvedValue([]);

      const { searchUsersWithRelationships } =
        await import("../../actions/stream/chat/user.action");

      const results = await searchUsersWithRelationships("test");

      // Only the connected user survives the filter.
      expect(results).toHaveLength(1);
      expect(results[0].id).toBe("user-with-rel");
      expect(results[0].hasRelationship).toBe(true);
    });

    it("should throw and log error on failure", async () => {
      mockPrisma.user.findMany.mockRejectedValue(new Error("DB failure"));

      const { searchUsersWithRelationships } =
        await import("../../actions/stream/chat/user.action");

      await expect(searchUsersWithRelationships("test")).rejects.toThrow(
        "DB failure",
      );

      expect(mockLogger.error).toHaveBeenCalledWith(
        "User search failed",
        expect.any(Error),
        expect.objectContaining({ searchTerm: "test" }),
      );
    });

    it("should reject empty search term", async () => {
      const { searchUsersWithRelationships } =
        await import("../../actions/stream/chat/user.action");

      await expect(searchUsersWithRelationships("")).rejects.toThrow();
    });
  });
});
