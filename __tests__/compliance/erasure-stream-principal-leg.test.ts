/**
 * @vitest-environment node
 */

// The scrub's recording-upload abort has its own tests (erasure-recording-uploads).
// Profile files have their own suite (erasure-profile-files.test.ts); stubbed so no storage call is made.
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
const mockDrive = vi.hoisted(() => vi.fn(async (..._a: unknown[]) => null));
vi.mock("../../lib/stream/collaborator-access", () => ({
  driveCollaboratorRevocation: (...a: unknown[]) => mockDrive(...a),
}));
const mockEndCollaborations = vi.hoisted(() =>
  vi.fn(async (..._a: unknown[]) => [] as unknown[]),
);
vi.mock("../../lib/collaborators/ending", async () => ({
  ...(await vi.importActual<typeof import("../../lib/collaborators/ending")>(
    "../../lib/collaborators/ending",
  )),
  endCollaborationsForUser: (...a: unknown[]) => mockEndCollaborations(...a),
}));
vi.mock("../../lib/novu/client", () => ({
  isNovuConfigured: () => true,
  getNovuClient: () => ({}),
}));
vi.mock("../../lib/novu/subscriber", () => ({
  deleteSubscriber: vi.fn(async () => true),
}));
vi.mock("../../lib/storage/r2-client", async () => ({
  ...(await vi.importActual<typeof import("../../lib/storage/r2-client")>(
    "../../lib/storage/r2-client",
  )),
  isR2Configured: () => true,
}));
vi.mock("../../lib/stream/recording-storage", () => ({
  deleteRecordingAssets: vi.fn(async function () {
    return { success: true };
  }),
}));
vi.mock("../../lib/stream/recording-stream-delete", () => ({
  deleteStreamRecordingCopy: vi.fn(async function () {
    return { success: true };
  }),
}));

const mockPurgeProduct = vi.hoisted(() => vi.fn());
const mockPurgeReviews = vi.hoisted(() => vi.fn());
vi.mock("../../lib/data/public-cache", () => ({
  purgeDigitalProductSurfaces: (p: unknown) => mockPurgeProduct(p),
  purgeReviewSurfaces: () => mockPurgeReviews(),
}));

const mockRevokeUserToken = vi.hoisted(() =>
  vi.fn(async function () {
    return {};
  }),
);
const mockDeleteUsers = vi.hoisted(() =>
  vi.fn(async function () {
    return {};
  }),
);
const mockQueryChannels = vi.hoisted(() =>
  vi.fn(async (..._args: unknown[]) => [] as unknown[]),
);
let mockStreamConfigured = vi.hoisted(() => true);

vi.mock("../../lib/stream-client", () => ({
  isStreamConfigured: () => mockStreamConfigured,
  isExpectedStreamError: (err: unknown) =>
    Boolean(
      err &&
      typeof err === "object" &&
      "code" in err &&
      (err as { code?: number }).code === 16,
    ),
  getStreamChatClient: () => ({
    revokeUserToken: mockRevokeUserToken,
    deleteUsers: mockDeleteUsers,
    queryChannels: mockQueryChannels,
  }),
}));

import "../fixtures/erasure-side-legs-free";
import "../fixtures/erasure-outbound-free";
import {
  deleteStreamPrincipal,
  scrubUser,
  streamPrincipalCalls,
} from "@/lib/compliance/erasure/scrub-user";
import { runStreamDeletionStep } from "@/lib/compliance/erasure/stream-deletion";
import { supportScrubModels } from "../fixtures/support-erasure-models";
import { quietBookingModels } from "../fixtures/erasure-scrub-models";

const tx = {
  ...supportScrubModels(),
  user: {
    update: vi.fn(async function () {
      return {};
    }),
    findUnique: vi.fn(async function () {
      return { expertProfileId: null };
    }),
  },
  // The scrub re-reads the user's bookings on its own transaction: none hosted, none held.
  expertProfile: {
    updateMany: vi.fn(async function () {
      return { count: 0 };
    }),
    findFirst: vi.fn(async () => null),
  },
  ...quietBookingModels(),
  collaborator: { findMany: vi.fn(async () => []) },
  session: {
    deleteMany: vi.fn(async function () {
      return { count: 0 };
    }),
  },
  account: {
    deleteMany: vi.fn(async function () {
      return { count: 0 };
    }),
  },
  verification: { deleteMany: vi.fn(async () => ({ count: 0 })) },
  passkey: {
    deleteMany: vi.fn(async function () {
      return { count: 0 };
    }),
  },
  appointmentWaitlist: {
    deleteMany: vi.fn(async function () {
      return { count: 0 };
    }),
  },
  windowBackupInterest: {
    deleteMany: vi.fn(async function () {
      return { count: 0 };
    }),
  },
  erasureRequest: {
    updateManyAndReturn: vi.fn(async () => [{ id: "er-principal-1" }]),
  },
  streamRevocationOutbox: {
    createMany: vi.fn(async function () {
      return { count: 1 };
    }),
  },
};

const db = {
  user: {
    findUnique: vi.fn(async function () {
      return {
        id: "u-erased-1",
        erasedAt: null,
        pseudonymousId: null,
        razorpayCustomerId: null,
      };
    }),
  },
  ...supportScrubModels(),
  orgMembership: { findMany: vi.fn(async () => []) },
  payoutAccount: { findMany: vi.fn(async () => []) },
  streamRevocationOutbox: {
    updateMany: vi.fn(async function () {
      return { count: 1 };
    }),
  },
  // The request's STREAM step: not staged yet, so its first attempt creates it.
  vendorErasureOutbox: {
    findUnique: vi.fn(async () => null),
    updateMany: vi.fn(async function () {
      return { count: 0 };
    }),
    createMany: vi.fn(async function () {
      return { count: 1 };
    }),
  },
  $transaction: vi.fn(async (fn: (t: unknown) => Promise<unknown>) => fn(tx)),
};

/** The STREAM step's first recorded attempt. */
const streamStep = (data: Record<string, unknown>) => ({
  data: [
    {
      erasureRequestId: "er-principal-1",
      vendor: "STREAM",
      vendorRef: "u-erased-1",
      ...data,
    },
  ],
  skipDuplicates: true,
});

beforeEach(() => {
  vi.clearAllMocks();
  mockStreamConfigured = true;
  mockRevokeUserToken.mockResolvedValue({});
  mockDeleteUsers.mockResolvedValue({});
});

describe("DPDP erasure Stream principal leg", () => {
  it("hard-deletes the Stream user and messages from the STREAM step alone, which Stream holding no task settles", async () => {
    const result = await scrubUser(db as never, "u-erased-1");

    expect(result.scrubbed).toBe(true);
    // No revocation row for the person themselves: the STREAM step owns their Stream account.
    expect(tx.streamRevocationOutbox.createMany).toHaveBeenCalledWith({
      data: [],
      skipDuplicates: true,
    });
    expect(mockRevokeUserToken).toHaveBeenCalledWith(
      "u-erased-1",
      expect.any(Date),
    );
    expect(mockDeleteUsers).toHaveBeenCalledWith(["u-erased-1"], {
      user: "hard",
      messages: "hard",
    });
    expect(db.vendorErasureOutbox.createMany).toHaveBeenCalledWith(
      streamStep({
        status: "SENT",
        attempts: 1,
        nextRetryAt: null,
        lastError: null,
        completedAt: expect.any(Date),
      }),
    );
  });

  it("marks the person's chats on the scrub's transaction, before the STREAM step freezes them", async () => {
    await scrubUser(db as never, "u-erased-1");

    expect(tx.chatChannelDirtyMark.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          scope: "USER",
          scopeId: "u-erased-1",
          userId: null,
        }),
      ],
    });
    expect(
      tx.chatChannelDirtyMark.createMany.mock.invocationCallOrder[0],
    ).toBeLessThan(mockRevokeUserToken.mock.invocationCallOrder[0]);
  });

  it("schedules a retry backoff slot on the STREAM step when Stream's delete fails during scrubUser", async () => {
    mockDeleteUsers.mockRejectedValueOnce(new Error("Stream 429 rate limit"));

    await scrubUser(db as never, "u-erased-1");

    expect(db.vendorErasureOutbox.createMany).toHaveBeenCalledWith(
      streamStep({
        status: "RETRY",
        attempts: 1,
        lastError: "Stream 429 rate limit",
        nextRetryAt: expect.any(Date),
      }),
    );
  });

  it("treats Stream code 16 (already deleted) as no task in deleteStreamPrincipal", async () => {
    mockDeleteUsers.mockRejectedValueOnce(
      Object.assign(new Error("User not found"), { code: 16 }),
    );

    await expect(deleteStreamPrincipal("u-erased-1")).resolves.toBeNull();
  });

  describe("the other person's access to the one-to-one chats", () => {
    const streamStepAttempt = () =>
      runStreamDeletionStep(
        db as never,
        { erasureRequestId: "er-principal-1", userId: "u-erased-1" },
        new Date(),
        streamPrincipalCalls,
      );
    const chat = (id: string) => ({
      id,
      updatePartial: vi.fn(async function (_update: unknown) {
        return {};
      }),
    });

    it("freezes them even when the token revoke fails, records the step for retry, and a retry revokes without freezing again", async () => {
      mockRevokeUserToken.mockRejectedValue(new Error("Stream 503 on revoke"));
      const direct = chat("dm-a-b");
      mockQueryChannels.mockResolvedValueOnce([direct]);

      await scrubUser(db as never, "u-erased-1");

      expect(direct.updatePartial).toHaveBeenCalledWith({
        set: { frozen: true },
      });
      expect(mockDeleteUsers).not.toHaveBeenCalled();
      expect(db.vendorErasureOutbox.createMany).toHaveBeenCalledWith(
        streamStep({
          status: "RETRY",
          attempts: 1,
          lastError: "Stream 503 on revoke",
          nextRetryAt: expect.any(Date),
        }),
      );

      mockRevokeUserToken.mockResolvedValue({});
      await streamStepAttempt();

      expect(mockRevokeUserToken).toHaveBeenLastCalledWith(
        "u-erased-1",
        expect.any(Date),
      );
      expect(direct.updatePartial).toHaveBeenCalledTimes(1);
      expect(mockDeleteUsers).toHaveBeenCalled();
    });

    it("freezes them first after the commit, before the team revocations", async () => {
      mockEndCollaborations.mockResolvedValueOnce([
        {
          ref: { planType: "webinar", planId: "plan-1" },
          notices: {},
          wasOnTeam: true,
        },
      ]);
      const direct = chat("dm-a-b");
      mockQueryChannels.mockResolvedValueOnce([direct]);

      await scrubUser(db as never, "u-erased-1");

      expect(direct.updatePartial).toHaveBeenCalledWith({
        set: { frozen: true },
      });
      expect(mockDrive).toHaveBeenCalled();
      expect(direct.updatePartial.mock.invocationCallOrder[0]).toBeLessThan(
        mockDrive.mock.invocationCallOrder[0],
      );
    });

    it("freezes them before the Stream user goes, and leaves group chats open", async () => {
      const direct = ["dm-a-b", "dmo-org-pair", "dmh-pair", "consultation-1"];
      const chats = direct.map(chat);
      const team = chat("collab-webinar-plan-1");
      mockQueryChannels.mockResolvedValueOnce([...chats, team]);

      await streamStepAttempt();

      expect(mockQueryChannels.mock.calls[0][0]).toEqual({
        type: "messaging",
        members: { $in: ["u-erased-1"] },
        frozen: false,
      });
      for (const { updatePartial } of chats) {
        expect(updatePartial).toHaveBeenCalledWith({ set: { frozen: true } });
        expect(updatePartial.mock.invocationCallOrder[0]).toBeLessThan(
          mockDeleteUsers.mock.invocationCallOrder[0],
        );
      }
      expect(team.updatePartial).not.toHaveBeenCalled();
    });

    it("keeps the Stream user, whose membership finds them, until all are frozen", async () => {
      const stuck = chat("dm-a-b");
      stuck.updatePartial.mockRejectedValueOnce(new Error("Stream 503"));
      mockQueryChannels.mockResolvedValueOnce([stuck]);

      await expect(streamStepAttempt()).rejects.toThrow("Stream 503");
      expect(mockDeleteUsers).not.toHaveBeenCalled();
      // No delete was issued, so a later "no such user" may settle the step.
      expect(db.vendorErasureOutbox.createMany).not.toHaveBeenCalled();
    });
  });

  it("purges 1:1 recordings and withdraws RecordingConsent on scrubUser", async () => {
    const mockRecordingFindMany = vi.fn(async () => [{ id: "rec-1on1" }]);
    const mockRecordingClaim = vi.fn(async () => [
      {
        id: "rec-1on1",
        storagePath: null,
        streamCallId: null,
        streamRecordingId: null,
        removedAt: null,
      },
    ]);
    const mockRecordingUpdateMany = vi.fn(async function () {
      return { count: 1 };
    });
    const mockRecordingConsentUpdateMany = vi.fn(async function () {
      return { count: 1 };
    });

    const dbWithRecordings = {
      ...db,
      recording: {
        findMany: mockRecordingFindMany,
        updateManyAndReturn: mockRecordingClaim,
        updateMany: mockRecordingUpdateMany,
      },
      recordingConsent: {
        updateMany: mockRecordingConsentUpdateMany,
      },
    };

    await scrubUser(dbWithRecordings as never, "u-erased-1");

    expect(mockRecordingFindMany).toHaveBeenCalled();
    expect(mockRecordingClaim).toHaveBeenCalledWith({
      where: expect.objectContaining({
        id: "rec-1on1",
        status: { not: "EXPIRED" },
        OR: [
          { status: { not: "EXPIRED" } },
          {
            status: "EXPIRED",
            OR: [
              { storagePath: { not: null } },
              { streamRecordingId: { not: null } },
            ],
          },
        ],
      }),
      data: {
        status: "EXPIRED",
        recordingUrl: null,
        removedAt: expect.any(Date),
      },
      select: {
        id: true,
        storagePath: true,
        streamCallId: true,
        streamRecordingId: true,
        removedAt: true,
      },
    });
    expect(mockRecordingUpdateMany).toHaveBeenCalledWith({
      where: {
        id: "rec-1on1",
        status: "EXPIRED",
        storagePath: null,
        streamRecordingId: null,
      },
      data: {
        storagePath: null,
        thumbnailUrl: null,
        streamRecordingId: null,
        removedAt: expect.any(Date),
      },
    });
    expect(mockRecordingUpdateMany).toHaveBeenCalledTimes(1);
    expect(mockRecordingConsentUpdateMany).toHaveBeenCalledWith({
      where: { userId: "u-erased-1", decision: "GRANTED" },
      data: { decision: "DECLINED", decidedAt: expect.any(Date) },
    });
  });
});

describe("erasure purges the public caches after commit", () => {
  const recordings = {
    findMany: vi.fn(async () => []),
    updateMany: vi.fn(async function () {
      return { count: 0 };
    }),
  };
  const dbWithCaches = {
    ...db,
    recording: recordings,
    recordingConsent: {
      updateMany: vi.fn(async function () {
        return { count: 0 };
      }),
    },
  };

  it("purges each archived product after commit", async () => {
    (tx.digitalProduct.findMany as Mock).mockResolvedValueOnce([
      { expertProfileId: "cp1", slug: "pack" },
    ]);

    await scrubUser(dbWithCaches as never, "u-erased-1");

    expect(mockPurgeProduct).toHaveBeenCalledTimes(1);
    expect(mockPurgeProduct).toHaveBeenCalledWith({
      expertProfileId: "cp1",
      slug: "pack",
    });
  });

  it("purges the review surfaces when the erased user has reviews", async () => {
    const reviewCount = vi.fn(async () => 1);
    await scrubUser(
      { ...dbWithCaches, expertReview: { count: reviewCount } } as never,
      "u-erased-1",
    );

    expect(reviewCount).toHaveBeenCalledWith({
      where: {
        OR: [
          { learnerProfile: { userId: "u-erased-1" } },
          { expertProfile: { userId: "u-erased-1" } },
        ],
      },
    });
    expect(mockPurgeReviews).toHaveBeenCalledTimes(1);
  });

  it("does not purge the review surfaces when the user has no reviews", async () => {
    await scrubUser(
      {
        ...dbWithCaches,
        expertReview: { count: vi.fn(async () => 0) },
      } as never,
      "u-erased-1",
    );

    expect(mockPurgeReviews).not.toHaveBeenCalled();
  });

  it("does not purge products when the transaction throws", async () => {
    (tx.digitalProduct.findMany as Mock).mockResolvedValueOnce([
      { expertProfileId: "cp1", slug: "pack" },
    ]);
    db.$transaction.mockRejectedValueOnce(new Error("tx failed"));

    await expect(
      scrubUser(dbWithCaches as never, "u-erased-1"),
    ).rejects.toThrow();
    expect(mockPurgeProduct).not.toHaveBeenCalled();
  });
});
