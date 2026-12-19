/**
 * @jest-environment node
 */

// The scrub's recording-upload abort has its own tests (erasure-recording-uploads).
// Profile files have their own suite (erasure-profile-files.test.ts); stubbed so no storage call is made.
const mockDrive = jest.fn(async (..._a: unknown[]) => null);
jest.mock("../../lib/stream/collaborator-access", () => ({
  driveCollaboratorRevocation: (...a: unknown[]) => mockDrive(...a),
}));
const mockEndCollaborations = jest.fn(
  async (..._a: unknown[]) => [] as unknown[],
);
jest.mock("../../lib/collaborators/ending", () => ({
  ...jest.requireActual("../../lib/collaborators/ending"),
  endCollaborationsForUser: (...a: unknown[]) => mockEndCollaborations(...a),
}));
jest.mock("../../lib/novu/client", () => ({
  isNovuConfigured: () => true,
  getNovuClient: () => ({}),
}));
jest.mock("../../lib/novu/subscriber", () => ({
  deleteSubscriber: jest.fn(async () => true),
}));
jest.mock("../../lib/storage/r2-client", () => ({
  ...jest.requireActual("../../lib/storage/r2-client"),
  isR2Configured: () => true,
}));
jest.mock("../../lib/stream/recording-storage", () => ({
  deleteRecordingAssets: jest.fn(async () => ({ success: true })),
}));
jest.mock("../../lib/stream/recording-stream-delete", () => ({
  deleteStreamRecordingCopy: jest.fn(async () => ({ success: true })),
}));

const mockPurgeProduct = jest.fn();
const mockPurgeReviews = jest.fn();
jest.mock("../../lib/data/public-cache", () => ({
  purgeDigitalProductSurfaces: (p: unknown) => mockPurgeProduct(p),
  purgeReviewSurfaces: () => mockPurgeReviews(),
}));

const mockRevokeUserToken = jest.fn(async () => ({}));
const mockDeleteUsers = jest.fn(async () => ({}));
const mockQueryChannels = jest.fn(
  async (..._args: unknown[]) => [] as unknown[],
);
let mockStreamConfigured = true;

jest.mock("../../lib/stream-client", () => ({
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
    update: jest.fn(async () => ({})),
    findUnique: jest.fn(async () => ({ expertProfileId: null })),
  },
  // The scrub re-reads the user's bookings on its own transaction: none hosted, none held.
  expertProfile: {
    updateMany: jest.fn(async () => ({ count: 0 })),
    findFirst: jest.fn(async () => null),
  },
  ...quietBookingModels(),
  collaborator: { findMany: jest.fn(async () => []) },
  session: { deleteMany: jest.fn(async () => ({ count: 0 })) },
  account: { deleteMany: jest.fn(async () => ({ count: 0 })) },
  passkey: { deleteMany: jest.fn(async () => ({ count: 0 })) },
  appointmentWaitlist: { deleteMany: jest.fn(async () => ({ count: 0 })) },
  windowBackupInterest: { deleteMany: jest.fn(async () => ({ count: 0 })) },
  erasureRequest: {
    updateManyAndReturn: jest.fn(async () => [{ id: "er-principal-1" }]),
  },
  streamRevocationOutbox: { createMany: jest.fn(async () => ({ count: 1 })) },
};

const db = {
  user: {
    findUnique: jest.fn(async () => ({
      id: "u-erased-1",
      erasedAt: null,
      pseudonymousId: null,
      razorpayCustomerId: null,
    })),
  },
  ...supportScrubModels(),
  orgMembership: { findMany: jest.fn(async () => []) },
  payoutAccount: { findMany: jest.fn(async () => []) },
  streamRevocationOutbox: { updateMany: jest.fn(async () => ({ count: 1 })) },
  // The request's STREAM step: not staged yet, so its first attempt creates it.
  vendorErasureOutbox: {
    findUnique: jest.fn(async () => null),
    updateMany: jest.fn(async () => ({ count: 0 })),
    createMany: jest.fn(async () => ({ count: 1 })),
  },
  $transaction: jest.fn(async (fn: (t: unknown) => Promise<unknown>) => fn(tx)),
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
  jest.clearAllMocks();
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
      updatePartial: jest.fn(async (_update: unknown) => ({})),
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
    const mockRecordingFindMany = jest.fn(async () => [{ id: "rec-1on1" }]);
    const mockRecordingClaim = jest.fn(async () => [
      {
        id: "rec-1on1",
        storagePath: null,
        streamCallId: null,
        streamRecordingId: null,
        removedAt: null,
      },
    ]);
    const mockRecordingUpdateMany = jest.fn(async () => ({ count: 1 }));
    const mockRecordingConsentUpdateMany = jest.fn(async () => ({ count: 1 }));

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
    findMany: jest.fn(async () => []),
    updateMany: jest.fn(async () => ({ count: 0 })),
  };
  const dbWithCaches = {
    ...db,
    recording: recordings,
    recordingConsent: { updateMany: jest.fn(async () => ({ count: 0 })) },
  };

  it("purges each archived product after commit", async () => {
    (tx.digitalProduct.findMany as jest.Mock).mockResolvedValueOnce([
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
    const reviewCount = jest.fn(async () => 1);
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
        expertReview: { count: jest.fn(async () => 0) },
      } as never,
      "u-erased-1",
    );

    expect(mockPurgeReviews).not.toHaveBeenCalled();
  });

  it("does not purge products when the transaction throws", async () => {
    (tx.digitalProduct.findMany as jest.Mock).mockResolvedValueOnce([
      { expertProfileId: "cp1", slug: "pack" },
    ]);
    db.$transaction.mockRejectedValueOnce(new Error("tx failed"));

    await expect(
      scrubUser(dbWithCaches as never, "u-erased-1"),
    ).rejects.toThrow();
    expect(mockPurgeProduct).not.toHaveBeenCalled();
  });
});
