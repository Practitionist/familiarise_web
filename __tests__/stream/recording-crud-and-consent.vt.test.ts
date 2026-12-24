/**
 * @vitest-environment node
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mockGetSession = vi.hoisted(() => vi.fn());
const mockResolveMeetingAccess = vi.hoisted(() => vi.fn());
const mockGetRecordingNotice = vi.hoisted(() => vi.fn());
const mockRecordRecordingConsent = vi.hoisted(() => vi.fn());
const mockGetRecordingById = vi.hoisted(() => vi.fn());
const mockRecordingUpdate = vi.hoisted(() => vi.fn());
const mockRecordingUpdateMany = vi.hoisted(() => vi.fn());
const mockRecordingUpdateManyAndReturn = vi.hoisted(() => vi.fn());
const mockRecordingFindUnique = vi.hoisted(() => vi.fn());
const mockMeetingUpdate = vi.hoisted(() => vi.fn());
const mockDeleteRecordingAssets = vi.hoisted(() => vi.fn());
const mockStopRecording = vi.hoisted(() => vi.fn());

vi.mock("../../lib/auth-server", () => ({
  getSession: (...args: unknown[]) => mockGetSession(...args),
}));

vi.mock("../../lib/auth-helpers", () => ({
  // The route now authenticates through the banned-user-aware helper; this
  // suite's session fixtures still drive it.
  requireApiAuth: async () => ({ session: await mockGetSession() }),
}));

vi.mock("../../lib/meetings/access", () => ({
  resolveMeetingAccess: (...args: unknown[]) =>
    mockResolveMeetingAccess(...args),
}));

vi.mock("../../lib/stream/recording-consent", () => ({
  RECORDING_NOTICE_VERSION: 1,
  consentRegimeFor: () => "OPT_OUT",
  getRecordingNotice: (...args: unknown[]) => mockGetRecordingNotice(...args),
  recordRecordingConsent: (...args: unknown[]) =>
    mockRecordRecordingConsent(...args),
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
      meeting: {
        update: (...args: unknown[]) => mockMeetingUpdate(...args),
      },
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
    stopRecording: (...args: unknown[]) => mockStopRecording(...args),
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
import {
  GET as getRecordingConsent,
  POST as postRecordingConsent,
} from "../../app/api/meetings/[meetingId]/recording-consent/route";

describe("Recording CRUD & Mid-Call DPDP Consent Withdrawal", () => {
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

  describe("POST /api/meetings/[meetingId]/recording-consent", () => {
    it("immediately stops an active recording when a 1:1 participant withdraws consent", async () => {
      mockGetSession.mockResolvedValue({
        user: { id: "consultee-user-1", role: "LEARNER" },
      });
      mockResolveMeetingAccess.mockResolvedValue({
        hasAccess: true,
        meetingId: "meeting-1",
        streamCallId: "consultation-slot-1",
        isRecording: true,
        appointment: {
          consultationId: "cons-1",
        },
      });
      mockGetRecordingNotice.mockResolvedValue({
        required: true,
        regime: "CO_CONSENT",
        noticeVersion: "v1",
      });
      mockRecordRecordingConsent.mockResolvedValue(undefined);
      mockStopRecording.mockResolvedValue({ success: true });
      mockMeetingUpdate.mockResolvedValue({});

      const req = new NextRequest(
        "http://localhost:3000/api/meetings/meeting-1/recording-consent",
        {
          method: "POST",
          body: JSON.stringify({ decision: "DECLINED" }),
          headers: { "Content-Type": "application/json" },
        },
      );

      const res = await postRecordingConsent(req, {
        params: Promise.resolve({ meetingId: "meeting-1" }),
      });
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.decision).toBe("DECLINED");
      expect(data.recordingStopped).toBe(true);
      expect(mockStopRecording).toHaveBeenCalledWith(
        "consultation-slot-1",
        "consultee-user-1",
      );
      expect(mockMeetingUpdate).toHaveBeenCalledWith({
        where: { id: "meeting-1" },
        data: { isRecording: false },
      });
    });

    it("never asks or stores a decision for the host", async () => {
      mockGetSession.mockResolvedValue({
        user: { id: "consultant-user-1" },
      });
      mockResolveMeetingAccess.mockResolvedValue({
        hasAccess: true,
        role: "host",
        meetingId: "meeting-1",
        appointment: { consultationId: "cons-1" },
      });
      const params = { params: Promise.resolve({ meetingId: "meeting-1" }) };
      const url =
        "http://localhost:3000/api/meetings/meeting-1/recording-consent";

      const getRes = await getRecordingConsent(new NextRequest(url), params);
      expect(await getRes.json()).toMatchObject({
        required: false,
        decision: null,
      });

      const postRes = await postRecordingConsent(
        new NextRequest(url, {
          method: "POST",
          body: JSON.stringify({ decision: "DECLINED" }),
          headers: { "Content-Type": "application/json" },
        }),
        params,
      );
      expect(postRes.status).toBe(403);
      expect(mockGetRecordingNotice).not.toHaveBeenCalled();
      expect(mockRecordRecordingConsent).not.toHaveBeenCalled();
    });
  });
});
