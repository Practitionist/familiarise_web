/**
 * @vitest-environment node
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const mockGetSession = vi.hoisted(() => vi.fn());
const mockCheckConsent = vi.hoisted(() => vi.fn());
const mockRevokeUserToken = vi.hoisted(() => vi.fn());
const mockUpsertUser = vi.hoisted(() => vi.fn());
const mockUpsertUsers = vi.hoisted(() => vi.fn());
const mockQueryChannels = vi.hoisted(() => vi.fn());
const mockDeleteChannels = vi.hoisted(() => vi.fn());
const mockChannelRemoveMembers = vi.hoisted(() => vi.fn());
const mockUpdateCallMembers = vi.hoisted(() => vi.fn().mockResolvedValue({}));

const mockPrisma = vi.hoisted(() => ({
  user: {
    findUnique: vi.fn(),
    findMany: vi.fn(),
  },
  organization: {
    findMany: vi.fn(),
    update: vi.fn(),
  },
  orgMembership: {
    findMany: vi.fn(),
    update: vi.fn(),
  },
  webinar: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    findUnique: vi.fn(),
    updateMany: vi.fn(),
  },
  class: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    findUnique: vi.fn(),
    updateMany: vi.fn(),
  },
  consultation: {
    findMany: vi.fn(),
  },
  mentorship: {
    findMany: vi.fn(),
  },
  appointment: {
    findMany: vi.fn(),
  },
  meeting: {
    findMany: vi.fn(),
    updateMany: vi.fn(),
  },
  appointmentOccurrence: {
    findMany: vi.fn(),
  },
  recording: {
    findFirst: vi.fn().mockResolvedValue(null),
    findMany: vi.fn(),
  },
  chatChannel: { count: vi.fn(async () => 0) },
  orgAuditLog: {
    findFirst: vi.fn(),
    create: vi.fn(),
  },
}));

vi.mock("../../lib/auth-server", () => ({
  getSession: () => mockGetSession(),
}));

vi.mock("../../lib/auth-helpers", () => ({
  isPrivileged: (role?: string | null) => role === "ADMIN" || role === "STAFF",
}));

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: mockPrisma,
}));

vi.mock("../../lib/compliance/dpdp", () => ({
  checkConsent: (...args: unknown[]) => mockCheckConsent(...args),
  requireConsent: vi.fn().mockResolvedValue(undefined),
}));

const mockOrgStreamConfigured = vi.hoisted(() => vi.fn(() => true));
vi.mock("../../lib/stream-client", () => ({
  isStreamConfigured: () => mockOrgStreamConfigured(),
  isStreamVideoConfigured: () => false,
  generateVideoToken: () => "video-token-123",
  generateChatToken: () => "chat-token-123",
  withStreamCircuitBreaker: <T>(fn: () => Promise<T>) => fn(),
  StreamUnavailableError: class StreamUnavailableError extends Error {},
  isExpectedStreamError: () => false,
  getStreamVideoClient: () => ({
    video: {
      call: () => ({
        updateCallMembers: (...args: unknown[]) =>
          mockUpdateCallMembers(...args),
      }),
    },
  }),
  getStreamChatClient: () => ({
    upsertUser: (...args: unknown[]) => mockUpsertUser(...args),
    upsertUsers: (...args: unknown[]) => mockUpsertUsers(...args),
    queryChannels: (...args: unknown[]) => mockQueryChannels(...args),
    deleteChannels: (...args: unknown[]) => mockDeleteChannels(...args),
    revokeUserToken: (...args: unknown[]) => mockRevokeUserToken(...args),
    channel: (_type: string, id: string) => ({
      id,
      removeMembers: (...args: unknown[]) => mockChannelRemoveMembers(...args),
      updatePartial: vi.fn().mockResolvedValue({}),
      sendMessage: vi.fn().mockResolvedValue({}),
    }),
  }),
}));

vi.mock("../../lib/cron/with-cron-lock", async () => ({
  readJobCheckpoint: vi.fn().mockResolvedValue(null),
  withCronLock: (
    await vi.importActual<typeof import("../fixtures/lock-mocks")>(
      "../fixtures/lock-mocks",
    )
  ).runWithLease,
}));

// Loaded up front so that transforming these module graphs does not count against a test's timeout.
import "../../actions/stream/chat/user.action";
import "../../jobs/stream/wind-down-deactivated-orgs";

describe("Stream security, consent gates, and organization boundaries", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCheckConsent.mockResolvedValue(true);
    mockUpsertUser.mockResolvedValue({
      users: {
        "target-u1": {
          id: "target-u1",
          name: "Target User",
          email: "leak@example.com",
          role: "user",
        },
      },
    });
    mockUpsertUsers.mockResolvedValue({ users: {} });
    mockQueryChannels.mockResolvedValue([]);
    mockDeleteChannels.mockResolvedValue({});
    mockRevokeUserToken.mockResolvedValue(undefined);
    mockChannelRemoveMembers.mockResolvedValue({});
    mockPrisma.webinar.findFirst.mockResolvedValue(null);
    mockPrisma.webinar.findMany.mockResolvedValue([]);
    mockPrisma.class.findFirst.mockResolvedValue(null);
    mockPrisma.class.findMany.mockResolvedValue([]);
    mockPrisma.consultation.findMany.mockResolvedValue([]);
    mockPrisma.mentorship.findMany.mockResolvedValue([]);
    mockPrisma.appointment.findMany.mockResolvedValue([]);
    mockPrisma.meeting.findMany.mockResolvedValue([]);
    mockPrisma.appointmentOccurrence.findMany.mockResolvedValue([]);
    mockPrisma.recording.findMany.mockResolvedValue([]);
    mockPrisma.orgMembership.findMany.mockResolvedValue([]);
    mockPrisma.organization.findMany.mockResolvedValue([]);
    mockPrisma.orgAuditLog.findFirst.mockResolvedValue(null);
    mockPrisma.orgAuditLog.create.mockResolvedValue({});
  });

  describe("upsertUserToStream session guard and email stripping", () => {
    it("rejects unauthenticated upsertUserToStream calls when not serverTrusted", async () => {
      mockGetSession.mockResolvedValueOnce(null);

      const { upsertUserToStream } =
        await import("../../actions/stream/chat/user.action");

      await expect(upsertUserToStream("victim-id")).rejects.toThrow(
        "Unauthorized: sign in to sync Stream user",
      );
      expect(mockUpsertUser).not.toHaveBeenCalled();
    });

    it("rejects non-privileged direct callers attempting to sync another user", async () => {
      mockGetSession.mockResolvedValueOnce({
        user: { id: "caller-1", role: "LEARNER" },
      });

      const { upsertUserToStream } =
        await import("../../actions/stream/chat/user.action");

      await expect(upsertUserToStream("victim-id")).rejects.toThrow(
        "Forbidden: cannot sync another user to Stream",
      );
      expect(mockUpsertUser).not.toHaveBeenCalled();
    });

    it("allows trusted server callers via STREAM_SERVER_TRUSTED and strips email from response", async () => {
      mockPrisma.user.findUnique.mockResolvedValueOnce({
        id: "target-u1",
        name: "Target User",
        email: "secret@example.com",
        image: null,
        role: "EXPERT",
        deletedAt: null,
        deactivatedAt: null,
      });

      const { upsertUserToStream } =
        await import("../../actions/stream/chat/user.action");
      const STREAM_SERVER_TRUSTED = Symbol.for(
        "familiarise.stream.serverTrusted",
      );

      const response = await upsertUserToStream("target-u1", {
        serverTrusted: STREAM_SERVER_TRUSTED,
      });
      expect(mockUpsertUser).toHaveBeenCalledWith(
        expect.objectContaining({
          id: "target-u1",
          name: "Target User",
        }),
      );
      const returnedUsers = (
        response as { users?: Record<string, Record<string, unknown>> }
      )?.users;
      expect("email" in (returnedUsers?.["target-u1"] ?? {})).toBe(false);
    });
  });

  describe("tokenProvider STREAM_DATA_PROCESSING consent check", () => {
    it("blocks token minting without firing unawaited write side effects when STREAM_DATA_PROCESSING consent is missing", async () => {
      mockGetSession.mockResolvedValueOnce({
        user: { id: "user-no-consent", role: "LEARNER" },
      });
      mockPrisma.user.findUnique.mockResolvedValueOnce({
        id: "user-no-consent",
        erasedAt: null,
        banned: false,
      });
      mockCheckConsent.mockResolvedValueOnce(false);

      const { tokenProvider } =
        await import("../../actions/stream/chat/stream.action");

      const result = await tokenProvider("user-no-consent");
      expect(result).toEqual(
        expect.objectContaining({
          ok: false,
          refusal: expect.objectContaining({ code: "CONSENT_REQUIRED" }),
        }),
      );
      expect(mockRevokeUserToken).not.toHaveBeenCalled();
    });
  });

  describe("token minting is self-only for every role", () => {
    it.each([
      ["STAFF", "chatTokenProvider"],
      ["ADMIN", "chatTokenProvider"],
      ["STAFF", "tokenProvider"],
      ["ADMIN", "tokenProvider"],
    ] as const)(
      "refuses a %s caller minting %s for another user",
      async (role, action) => {
        mockGetSession.mockResolvedValueOnce({
          user: { id: "operator-1", role },
        });
        const actions = await import("../../actions/stream/chat/stream.action");

        await expect(actions[action]("customer-1")).rejects.toThrow(
          "Forbidden: cannot mint a token for another user",
        );
        expect(mockPrisma.user.findUnique).not.toHaveBeenCalled();
        expect(mockCheckConsent).not.toHaveBeenCalled();
      },
    );

    it.each(["STAFF", "ADMIN", "LEARNER"])(
      "mints chat and video tokens for a %s caller's own id",
      async (role) => {
        const session = { user: { id: "self-1", role } };
        const self = { id: "self-1", erasedAt: null, banned: false };
        mockGetSession
          .mockResolvedValueOnce(session)
          .mockResolvedValueOnce(session);
        mockPrisma.user.findUnique
          .mockResolvedValueOnce(self)
          .mockResolvedValueOnce(self);
        const { chatTokenProvider, tokenProvider } =
          await import("../../actions/stream/chat/stream.action");

        await expect(chatTokenProvider("self-1")).resolves.toEqual({
          ok: true,
          data: "chat-token-123",
        });
        await expect(tokenProvider("self-1")).resolves.toEqual({
          ok: true,
          data: "video-token-123",
        });
      },
    );
  });

  describe("Enterprise organization Stream revocation and wind-down", () => {
    it("reports a member revocation as still owed when Stream is not configured", async () => {
      mockOrgStreamConfigured.mockReturnValueOnce(false);
      const { revokeMemberStreamAccess } =
        await import("../../lib/stream/org-access-revocation");
      const result = await revokeMemberStreamAccess({
        orgId: "org-a",
        userId: "user-a",
      });
      expect(result).toEqual({
        channelsRemoved: 0,
        tokenRevoked: false,
        complete: false,
        failures: ["Stream is not configured"],
      });
      expect(mockPrisma.webinar.findMany).not.toHaveBeenCalled();
    });

    it("delegates a member-surface discovery failure to the invocation reporter", async () => {
      const error = new Error("surface lookup failed");
      mockPrisma.webinar.findMany.mockRejectedValueOnce(error);
      const { revokeMemberStreamAccess } =
        await import("../../lib/stream/org-access-revocation");
      const failureReporter = { add: vi.fn(), flush: vi.fn() };
      const result = await revokeMemberStreamAccess({
        orgId: "org-a",
        userId: "user-a",
        failureReporter,
      });
      expect(result.complete).toBe(false);
      expect(result.failures).toEqual([
        "loadOrgStreamSurfaces:surface lookup failed",
      ]);
      expect(failureReporter.add).toHaveBeenCalledWith(
        "wind-down-member-removal",
        error,
        { userId: "user-a", orgId: "org-a" },
      );
      expect(failureReporter.flush).not.toHaveBeenCalled();
    });

    it("revokes org-scoped channels and the member's Stream tokens on removal", async () => {
      mockPrisma.webinar.findMany.mockResolvedValueOnce([{ id: "web-org-1" }]);

      const { revokeMemberStreamAccess } =
        await import("../../lib/stream/org-access-revocation");

      const res = await revokeMemberStreamAccess({
        orgId: "org123456789",
        userId: "u1",
      });
      expect(res.complete).toBe(true);
      expect(res.tokenRevoked).toBe(true);
      expect(res.channelsRemoved).toBe(1);
      expect(mockChannelRemoveMembers).toHaveBeenCalledWith(["u1"]);
      expect(mockRevokeUserToken).toHaveBeenCalledWith("u1", expect.any(Date));
    });

    it("owes nothing for a member Stream deleted, and still removes their channels", async () => {
      mockRevokeUserToken.mockRejectedValueOnce(
        new Error("StreamChat error code 16: user u1 was deleted"),
      );
      const { revokeMemberStreamAccess } =
        await import("../../lib/stream/org-access-revocation");
      const res = await revokeMemberStreamAccess({
        orgId: "org123456789",
        userId: "u1",
      });
      expect(res.failures).toEqual([]);
      expect(res.complete).toBe(true);
    });

    it("starts no further Stream request once the signal aborts during the token revoke", async () => {
      mockPrisma.webinar.findMany.mockResolvedValue([{ id: "web-org-1" }]);
      mockPrisma.appointmentOccurrence.findMany.mockResolvedValue([
        { id: "occ-1", meeting: { streamCallId: "occurrence-1" } },
      ]);
      const controller = new AbortController();
      mockRevokeUserToken.mockImplementationOnce(async () => {
        controller.abort();
      });

      const { revokeMemberStreamAccess } =
        await import("../../lib/stream/org-access-revocation");
      const res = await revokeMemberStreamAccess({
        orgId: "org123456789",
        userId: "u1",
        signal: controller.signal,
      });

      expect(res.complete).toBe(false);
      expect(mockQueryChannels).not.toHaveBeenCalled();
      expect(mockChannelRemoveMembers).not.toHaveBeenCalled();
      expect(mockUpdateCallMembers).not.toHaveBeenCalled();
    });

    it("reports removal incomplete when the member sits in more open org calls than one pass covers", async () => {
      const page = (offset: number) =>
        Array.from({ length: 50 }, (_, i) => ({
          id: `occ-${String(offset + i).padStart(4, "0")}`,
          meeting: { streamCallId: `occurrence-${offset + i}` },
        }));
      mockPrisma.appointmentOccurrence.findMany
        .mockResolvedValueOnce(page(0))
        .mockResolvedValueOnce(page(50));

      const { revokeMemberStreamAccess } =
        await import("../../lib/stream/org-access-revocation");
      const res = await revokeMemberStreamAccess({
        orgId: "org123456789",
        userId: "u1",
      });

      expect(mockUpdateCallMembers).toHaveBeenCalledTimes(100);
      expect(res.complete).toBe(false);
    });

    it("winds down deactivated organizations, leaving chats to the reconciler, without revoking member global tokens", async () => {
      mockPrisma.organization.findMany.mockResolvedValueOnce([
        {
          id: "org-winddown-1",
          deletedAt: new Date("2026-01-01T00:00:00Z"),
          updatedAt: new Date("2026-01-01T00:00:00Z"),
          streamRecordingRetentionDays: 30,
        },
      ]);
      const { windDownDeactivatedOrgs } =
        await import("../../jobs/stream/wind-down-deactivated-orgs");

      const summary = await windDownDeactivatedOrgs();
      expect(summary.orgsScanned).toBe(1);
      expect(mockPrisma.chatChannel.count).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ organizationId: "org-winddown-1" }),
        }),
      );
      expect(mockRevokeUserToken).not.toHaveBeenCalled();
    });
  });

  describe("Rate-limit pacing constants", () => {
    it("enforces 10_000ms pacing on deleteUsers batches", async () => {
      const { DELETE_USERS_PACING_MS } =
        await import("../../scripts/stream/stream-sync");

      expect(DELETE_USERS_PACING_MS).toBe(10_000);
    });
  });

  describe("Enterprise org scoping for chat search routes", () => {
    it("builds org-scoped and personal-scoped Prisma filters from searchParams", async () => {
      const { buildBookingOrgScopeWhere } =
        await import("../../lib/stream/event-channel-service");

      const orgParams = new URLSearchParams("q=test&scope=org:org-acme");
      expect(buildBookingOrgScopeWhere(orgParams, "consultationPlan")).toEqual({
        OR: [
          { appointment: { organizationId: "org-acme" } },
          { consultationPlan: { organizationId: "org-acme" } },
        ],
      });

      const personalParams = new URLSearchParams("q=test&scope=personal");
      expect(buildBookingOrgScopeWhere(personalParams, "webinarPlan")).toEqual({
        webinarPlan: { organizationId: null },
        OR: [
          { appointment: { is: null } },
          { appointment: { organizationId: null } },
        ],
      });

      const defaultParams = new URLSearchParams("q=test");
      expect(
        buildBookingOrgScopeWhere(defaultParams, "mentorshipPlan"),
      ).toBeUndefined();
    });
  });
});
