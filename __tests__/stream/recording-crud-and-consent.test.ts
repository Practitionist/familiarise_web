/**
 * @vitest-environment node
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mockGetSession = vi.hoisted(() => vi.fn());
const mockGetRecordingById = vi.hoisted(() => vi.fn());
const mockRecordingUpdate = vi.hoisted(() => vi.fn());
const mockRecordingUpdateMany = vi.hoisted(() => vi.fn());
const mockRecordingUpdateManyAndReturn = vi.hoisted(() => vi.fn());
const mockRecordingFindUnique = vi.hoisted(() => vi.fn());
const mockDeleteRecordingAssets = vi.hoisted(() => vi.fn());

vi.mock("../../lib/auth-server", () => ({
  getSession: (...args: unknown[]) => mockGetSession(...args),
}));

vi.mock("../../lib/auth-helpers", () => ({
  // The route now authenticates through the banned-user-aware helper; this
  // suite's session fixtures still drive it.
  requireApiAuth: async () => ({ session: await mockGetSession() }),
}));

vi.mock("../../lib/prisma", () => {
  const recording = {
    update: (...args: unknown[]) => mockRecordingUpdate(...args),
    updateMany: (...args: unknown[]) => mockRecordingUpdateMany(...args),
    updateManyAndReturn: (...args: unknown[]) =>
      mockRecordingUpdateManyAndReturn(...args),
    findUnique: (...args: unknown[]) => mockRecordingFindUnique(...args),
  };
  return {
    __esModule: true,
    default: {
      $transaction: (run: (tx: unknown) => unknown) => run({ recording }),
      recording,
    },
  };
});

const mockStageRemoved = vi.hoisted(() =>
  vi.fn(async function (..._args: unknown[]) {
    return {};
  }),
);
// The write rule has its own suite; here the fixtures' plan owner is the only writer.
vi.mock("../../lib/stream/recording-write-access", () => ({
  resolveRecordingWriteAccess: async (user: { expertProfileId?: string }) =>
    user.expertProfileId === "consultant-profile-1"
      ? { allowed: true, via: "host" }
      : { allowed: false },
}));
vi.mock("../../lib/stream/recording-removal-notice", () => ({
  prepareRecordingRemovedNotice: async (args: unknown) => args,
  stageRecordingRemovedNotice: (...args: unknown[]) =>
    mockStageRemoved(...args),
}));

vi.mock("../../lib/stream/recording-storage", () => ({
  getBestRecordingUrl: vi.fn(),
  deleteRecordingAssets: (...args: unknown[]) =>
    mockDeleteRecordingAssets(...args),
}));

vi.mock("../../lib/stream/recording-service", () => ({
  RecordingService: {
    getRecordingById: (...args: unknown[]) => mockGetRecordingById(...args),
  },
}));

vi.mock("../../lib/stream-logger", () => ({
  streamLogger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

import {
  PATCH as patchRecording,
  DELETE as deleteRecording,
} from "../../app/api/stream/recordings/[recordingId]/route";

describe("Recording CRUD", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("PATCH /api/stream/recordings/[recordingId]", () => {
    it("allows the host consultant to rename a recording", async () => {
      mockGetSession.mockResolvedValue({
        user: {
          id: "consultant-user-1",
          role: "CONSULTANT",
          expertProfileId: "consultant-profile-1",
        },
      });
      mockGetRecordingById.mockResolvedValue({
        id: "rec-1",
        title: "Old Title",
        meeting: {
          occurrence: {
            appointment: {
              consultation: {
                consultationPlan: {
                  expertProfileId: "consultant-profile-1",
                },
              },
              mentorship: null,
              webinar: null,
              class: null,
            },
          },
        },
      });
      mockRecordingUpdate.mockResolvedValue({
        id: "rec-1",
        title: "New Session Title",
        recordingUrl: "https://internal.example/raw.mp4",
        storagePath: "recordings/rec-1.mp4",
        updatedAt: new Date("2026-03-10T10:00:00Z"),
      });

      const req = new NextRequest(
        "http://localhost:3000/api/stream/recordings/rec-1",
        {
          method: "PATCH",
          body: JSON.stringify({ title: "New Session Title" }),
          headers: { "Content-Type": "application/json" },
        },
      );

      const res = await patchRecording(req, {
        params: Promise.resolve({ recordingId: "rec-1" }),
      });
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.recording.title).toBe("New Session Title");
      expect(data.recording.storagePath).toBeUndefined();
      expect(data.recording.recordingUrl).toBeUndefined();
    });

    it("rejects non-owners with 403", async () => {
      mockGetSession.mockResolvedValue({
        user: {
          id: "other-user",
          role: "CONSULTANT",
          expertProfileId: "other-consultant-profile",
        },
      });
      mockGetRecordingById.mockResolvedValue({
        id: "rec-1",
        title: "Old Title",
        meeting: {
          occurrence: {
            appointment: {
              consultation: {
                consultationPlan: {
                  expertProfileId: "consultant-profile-1",
                },
              },
              mentorship: null,
              webinar: null,
              class: null,
            },
          },
        },
      });

      const req = new NextRequest(
        "http://localhost:3000/api/stream/recordings/rec-1",
        {
          method: "PATCH",
          body: JSON.stringify({ title: "Attempted Rename" }),
          headers: { "Content-Type": "application/json" },
        },
      );

      const res = await patchRecording(req, {
        params: Promise.resolve({ recordingId: "rec-1" }),
      });
      expect(res.status).toBe(403);
    });
  });

  describe("DELETE /api/stream/recordings/[recordingId]", () => {
    it("deletes storage objects and marks recording EXPIRED when authorized", async () => {
      mockGetSession.mockResolvedValue({
        user: {
          id: "consultant-user-1",
          role: "CONSULTANT",
          expertProfileId: "consultant-profile-1",
        },
      });
      mockGetRecordingById.mockResolvedValue({
        id: "rec-del",
        status: "AVAILABLE",
        storagePath: "recordings/rec-del.mp4",
        meeting: {
          occurrence: {
            appointment: {
              consultation: {
                consultationPlan: {
                  expertProfileId: "consultant-profile-1",
                },
              },
              mentorship: null,
              webinar: null,
              class: null,
            },
          },
        },
      });
      mockDeleteRecordingAssets.mockResolvedValue({ success: true });
      mockRecordingUpdateManyAndReturn.mockResolvedValueOnce([
        { id: "rec-del", storagePath: "recordings/rec-del.mp4" },
      ]);
      mockRecordingUpdateMany.mockResolvedValue({ count: 1 });
      mockRecordingFindUnique.mockResolvedValue({ id: "rec-del" });

      const req = new NextRequest(
        "http://localhost:3000/api/stream/recordings/rec-del",
        { method: "DELETE" },
      );

      const res = await deleteRecording(req, {
        params: Promise.resolve({ recordingId: "rec-del" }),
      });
      expect(res.status).toBe(200);
      // The row is CAS-expired before any stored object is touched.
      expect(mockRecordingUpdateManyAndReturn).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: "rec-del", status: "AVAILABLE" },
          data: {
            status: "EXPIRED",
            recordingUrl: null,
            removedAt: expect.any(Date),
            removalReason: "EXPERT_DELETED",
          },
        }),
      );
      expect(mockStageRemoved).toHaveBeenCalledTimes(1);
      expect(
        mockRecordingUpdateManyAndReturn.mock.invocationCallOrder[0],
      ).toBeLessThan(mockDeleteRecordingAssets.mock.invocationCallOrder[0]);
      expect(mockDeleteRecordingAssets).toHaveBeenCalledWith(
        { id: "rec-del", storagePath: "recordings/rec-del.mp4" },
        undefined,
      );
      expect(mockRecordingUpdateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: "rec-del", status: "EXPIRED" },
          data: expect.objectContaining({
            storagePath: null,
            thumbnailUrl: null,
          }),
        }),
      );
    });

    it("refuses with 409 and deletes nothing when the row changed status mid-request", async () => {
      mockGetSession.mockResolvedValue({
        user: {
          id: "consultant-user-1",
          role: "CONSULTANT",
          expertProfileId: "consultant-profile-1",
        },
      });
      mockGetRecordingById.mockResolvedValue({
        id: "rec-del",
        status: "READY",
        storagePath: null,
        meeting: {
          occurrence: {
            appointment: {
              consultation: {
                consultationPlan: {
                  expertProfileId: "consultant-profile-1",
                },
              },
              mentorship: null,
              webinar: null,
              class: null,
            },
          },
        },
      });
      mockDeleteRecordingAssets.mockResolvedValue({ success: true });
      // A copy finished between the read and the write: READY is now AVAILABLE.
      mockRecordingUpdateManyAndReturn.mockResolvedValueOnce([]);
      mockRecordingUpdateMany.mockResolvedValue({ count: 0 });

      const raced = await deleteRecording(
        new NextRequest("http://localhost:3000/api/stream/recordings/rec-del", {
          method: "DELETE",
        }),
        { params: Promise.resolve({ recordingId: "rec-del" }) },
      );
      expect(raced.status).toBe(409);
      expect(mockDeleteRecordingAssets).not.toHaveBeenCalled();
    });

    it("keeps the deletion when the asset delete fails, leaving pointers for the expiry sweep", async () => {
      mockGetSession.mockResolvedValue({
        user: {
          id: "consultant-user-1",
          role: "CONSULTANT",
          expertProfileId: "consultant-profile-1",
        },
      });
      mockGetRecordingById.mockResolvedValue({
        id: "rec-del",
        status: "AVAILABLE",
        storagePath: "recordings/rec-del.mp4",
        meeting: {
          occurrence: {
            appointment: {
              consultation: {
                consultationPlan: {
                  expertProfileId: "consultant-profile-1",
                },
              },
              mentorship: null,
              webinar: null,
              class: null,
            },
          },
        },
      });
      mockRecordingUpdateManyAndReturn.mockResolvedValueOnce([
        { id: "rec-del", storagePath: "recordings/rec-del.mp4" },
      ]);
      mockDeleteRecordingAssets.mockResolvedValue({
        success: false,
        error: "R2 DELETE failed",
      });
      mockRecordingFindUnique.mockResolvedValue({ id: "rec-del" });

      const res = await deleteRecording(
        new NextRequest("http://localhost:3000/api/stream/recordings/rec-del", {
          method: "DELETE",
        }),
        { params: Promise.resolve({ recordingId: "rec-del" }) },
      );
      expect(res.status).toBe(200);
      expect(mockRecordingUpdateMany).not.toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ storagePath: null }),
        }),
      );
    });
  });
});
