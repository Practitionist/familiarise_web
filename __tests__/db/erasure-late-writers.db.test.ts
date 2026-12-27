/**
 * Files that land after an erasure's first pass, on real Postgres: a recording
 * copy, a Stream recording and a signed upload that began before the erasure.
 * The request stays open until a pass that began after they could all have
 * ended finds nothing, and that pass deletes what they left.
 */
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import prisma from "../../lib/prisma";
import { fakeStorage, PDF_BYTES } from "../fixtures/fake-object-storage";
import { retryModerationEnforcement } from "../../scripts/cleanup/retry-moderation-enforcement";
import { transferRecording } from "../../lib/stream/recording-transfer-service";
import { handleRecordingReady } from "../../lib/stream/recording-handlers";
import { streamRecordingReadySchema } from "../../schemas/webhooks/stream";
import { seedConsultationRoom } from "./stream/harness-rooms";
import { eraseRequest } from "../fixtures/erasure-door";
import { seedUser } from "./seed";

vi.mock(
  "../../lib/supabase-storage-core",
  async () =>
    (
      await vi.importActual<typeof import("../fixtures/fake-object-storage")>(
        "../fixtures/fake-object-storage",
      )
    ).fakeStorageCore,
);
/** R2 as a set of keys; `beforePublish` holds a copy back, `failDeletes` answers 503, `configured` is the runtime's settings. */
const mockR2 = vi.hoisted(() => ({
  keys: new Set<string>(),
  configured: true,
  failDeletes: false,
  beforePublish: null as null | (() => Promise<void>),
}));
vi.mock("../../lib/storage/r2-client", async () => ({
  ...(await vi.importActual<typeof import("../../lib/storage/r2-client")>(
    "../../lib/storage/r2-client",
  )),
  isR2Configured: () => mockR2.configured,
  listR2Keys: async ({ prefix }: { prefix: string }) => {
    if (!mockR2.configured) throw new Error("R2 is not configured");
    return {
      keys: [...mockR2.keys].filter((key) => key.startsWith(prefix)),
      truncated: false,
    };
  },
  deleteR2Object: async ({ key }: { key: string }) => {
    if (mockR2.failDeletes) return { success: false, error: "R2 503" };
    mockR2.keys.delete(key);
    return { success: true };
  },
  abortR2MultipartUpload: async () => ({ success: true }),
  streamMultipartToR2: async ({ key }: { key: string }) => {
    await mockR2.beforePublish?.();
    mockR2.keys.add(key);
    return { key, size: 4, parts: 1 };
  },
  headR2Object: async () => ({ contentLength: 4 }),
}));
/** Stream's recordings by call id, and the calls of each occurrence. */
const mockStream = vi.hoisted(() => ({
  files: new Map<string, string[]>(),
  calls: new Map<string, string[]>(),
  down: false,
}));
vi.mock("../../lib/stream-client", async () => ({
  ...(await vi.importActual<
    typeof import("../fixtures/erasure-stream-client-stub")
  >("../fixtures/erasure-stream-client-stub")),
  withStreamCircuitBreaker: (run: () => unknown) => run(),
  getStreamVideoClient: () => ({
    video: {
      queryCalls: async ({
        filter_conditions: filter,
      }: {
        filter_conditions: { "custom.occurrenceId": { $eq: string } };
      }) => {
        if (mockStream.down) throw new Error("stream 503");
        const ids = mockStream.calls.get(filter["custom.occurrenceId"].$eq);
        return {
          calls: (ids ?? []).map((id) => ({ call: { id, type: "default" } })),
        };
      },
      call: (_type: string, id: string) => ({
        listRecordings: async () => {
          if (mockStream.down) throw new Error("stream 503");
          const at = new Date();
          return {
            recordings: (mockStream.files.get(id) ?? []).map((filename) => ({
              filename,
              url: `https://stream.cloudfront.net/${filename}`,
              start_time: at,
              end_time: at,
              session_id: "session-1",
            })),
          };
        },
        deleteRecording: async ({ filename }: { filename: string }) => {
          const files = mockStream.files.get(id) ?? [];
          mockStream.files.set(
            id,
            files.filter((f) => f !== filename),
          );
        },
      }),
    },
  }),
}));
vi.mock("../../lib/novu/subscriber", () => ({
  deleteSubscriber: async () => true,
}));
vi.mock("../../lib/novu/client", async () => ({
  ...(await vi.importActual<typeof import("../../lib/novu/client")>(
    "../../lib/novu/client",
  )),
  isNovuConfigured: () => true,
}));
// The sweep's mutual exclusion is a lease the database tier need not hold.
vi.mock("../../lib/cron/with-cron-lock", async () => ({
  ...(await vi.importActual<typeof import("../../lib/cron/with-cron-lock")>(
    "../../lib/cron/with-cron-lock",
  )),
  withCronLock: (_job: string, _opts: unknown, fn: () => unknown) => fn(),
}));
const mockOperator = vi.hoisted(() => ({ id: "" }));
vi.mock("../../lib/auth-helpers", async () => ({
  ...(await vi.importActual<typeof import("../../lib/auth-helpers")>(
    "../../lib/auth-helpers",
  )),
  requireBackofficeSurface: async () => ({
    session: {
      user: { id: mockOperator.id, role: "ADMIN" },
      session: { createdAt: new Date() },
    },
  }),
}));

import { POST } from "../../app/api/admin/erasure-requests/[id]/process/route";

const HOUR = 60 * 60 * 1000;

beforeAll(async () => {
  mockOperator.id = (await seedUser("ADMIN")).userId;
});
beforeEach(() => {
  fakeStorage.reset();
  mockR2.keys.clear();
  mockR2.configured = true;
  mockR2.failDeletes = false;
  mockR2.beforePublish = null;
  mockStream.files.clear();
  mockStream.calls.clear();
  mockStream.down = false;
  vi.spyOn(globalThis, "fetch").mockImplementation(
    async () =>
      new Response("copy", {
        headers: { "content-length": "4", "content-type": "video/mp4" },
      }),
  );
});
afterEach(() => vi.restoreAllMocks());

/** A held consultation whose learner has asked to be erased. */
async function seedLearnerErasure() {
  const room = await seedConsultationRoom(3);
  await prisma.consultation.updateMany({
    where: { appointment: { id: room.appointmentId } },
    data: { status: "COMPLETED" },
  });
  const request = await prisma.erasureRequest.create({
    data: { userId: room.learnerId, status: "PENDING" },
  });
  return { ...room, requestId: request.id };
}
type Erasure = Awaited<ReturnType<typeof seedLearnerErasure>>;

const process = (erasure: Erasure) =>
  POST(eraseRequest(erasure.requestId), {
    params: Promise.resolve({ id: erasure.requestId }),
  });

const requestStatus = (erasure: Erasure) =>
  prisma.erasureRequest
    .findUniqueOrThrow({
      where: { id: erasure.requestId },
      select: { status: true },
    })
    .then((row) => row.status);

const storageStep = (erasure: Erasure) =>
  prisma.vendorErasureOutbox.findUniqueOrThrow({
    where: {
      erasureRequestId_vendor_vendorRef: {
        erasureRequestId: erasure.requestId,
        vendor: "STORAGE",
        vendorRef: erasure.learnerId,
      },
    },
    select: {
      id: true,
      status: true,
      attempts: true,
      nextRetryAt: true,
      lastError: true,
    },
  });

/** Moves the erasure four hours into the past, so the late-write window has closed. */
async function letTheWindowClose(erasure: Erasure) {
  const ago = new Date(Date.now() - 4 * HOUR);
  await prisma.user.update({
    where: { id: erasure.learnerId },
    data: { erasedAt: ago },
  });
  await prisma.recording.updateMany({
    where: { meetingId: erasure.meetingId, removedAt: { not: null } },
    data: { removedAt: ago },
  });
  await prisma.vendorErasureOutbox.updateMany({
    where: { erasureRequestId: erasure.requestId, vendor: "STORAGE" },
    // The oldest row, so the sweep reaches it before any other suite's.
    data: { nextRetryAt: ago, createdAt: new Date("2000-01-01T00:00:00Z") },
  });
}

async function seedRecording(
  erasure: Erasure,
  data: { status: "READY" | "RECORDING"; streamRecordingId: string | null },
) {
  return prisma.recording.create({
    data: {
      title: "Database tier recording",
      recordingUrl: "https://stream.cloudfront.net/source.mp4",
      durationInMinutes: 60,
      recordedAt: erasure.startsAt,
      meetingId: erasure.meetingId,
      streamCallId: erasure.streamCallId,
      storageType: "STREAM_S3",
      streamUrlExpiresAt: new Date(Date.now() + 24 * HOUR),
      ...data,
    },
    select: { id: true },
  });
}

it("keeps the request open for a running recording copy and deletes what it publishes after the erasure", async () => {
  const erasure = await seedLearnerErasure();
  const recording = await seedRecording(erasure, {
    status: "READY",
    streamRecordingId: `${randomUUID()}.mp4`,
  });
  let publish = () => {};
  const held = new Promise<void>((resolve) => {
    publish = resolve;
  });
  let reached = () => {};
  const copying = new Promise<void>((resolve) => {
    reached = resolve;
  });
  mockR2.beforePublish = () => {
    reached();
    return held;
  };
  const copy = transferRecording(recording.id);
  await copying;

  const response = await process(erasure);

  // The copy completes after the erasure's listing, and its own cleanup fails.
  mockR2.failDeletes = true;
  publish();
  expect((await copy).status).toBe("failed");
  mockR2.failDeletes = false;
  expect([...mockR2.keys]).toEqual([
    `recordings/${recording.id}/attempt-1.mp4`,
  ]);
  expect(response.status).toBe(202);
  expect(await requestStatus(erasure)).toBe("IN_PROGRESS");

  await letTheWindowClose(erasure);
  await retryModerationEnforcement();

  expect([...mockR2.keys]).toEqual([]);
  expect(await requestStatus(erasure)).toBe("COMPLETED");
});

it("deletes a Stream recording whose file name never reached its row", async () => {
  const erasure = await seedLearnerErasure();
  await seedRecording(erasure, {
    status: "RECORDING",
    streamRecordingId: null,
  });
  mockStream.files.set(erasure.streamCallId, ["unnamed.mp4"]);

  await process(erasure);

  expect(mockStream.files.get(erasure.streamCallId)).toEqual([]);
});

it("deletes a Stream recording that no row names and that appears after the erasure, before completing", async () => {
  const erasure = await seedLearnerErasure();
  await process(erasure);
  mockStream.files.set(erasure.streamCallId, ["late.mp4"]);
  expect(await requestStatus(erasure)).toBe("IN_PROGRESS");

  await letTheWindowClose(erasure);
  mockStream.down = true;
  await retryModerationEnforcement();

  // Stream could not say, so the step is still owed and spends an attempt.
  expect(await requestStatus(erasure)).toBe("IN_PROGRESS");
  expect(await storageStep(erasure)).toMatchObject({
    status: "RETRY",
    attempts: 1,
  });

  mockStream.down = false;
  await letTheWindowClose(erasure);
  await retryModerationEnforcement();

  expect(mockStream.files.get(erasure.streamCallId)).toEqual([]);
  expect(await requestStatus(erasure)).toBe("COMPLETED");
});

it("discards a recording Stream announces for a session whose learner has been erased", async () => {
  const erasure = await seedLearnerErasure();
  await process(erasure);
  mockStream.files.set(erasure.streamCallId, ["announced.mp4"]);

  await handleRecordingReady(
    streamRecordingReadySchema.parse({
      type: "call.recording_ready",
      call_cid: `default:${erasure.streamCallId}`,
      created_at: new Date().toISOString(),
      call_recording: {
        filename: "announced.mp4",
        url: "https://stream.cloudfront.net/announced.mp4",
        start_time: erasure.startsAt.toISOString(),
        end_time: erasure.endsAt.toISOString(),
        session_id: "session-1",
      },
    }),
  );

  expect(mockStream.files.get(erasure.streamCallId)).toEqual([]);
  expect(
    await prisma.recording.count({
      where: { meetingId: erasure.meetingId, status: { not: "EXPIRED" } },
    }),
  ).toBe(0);
});

it("keeps the request open while an earlier signed upload URL still works and deletes what lands on it", async () => {
  const erasure = await seedLearnerErasure();

  const response = await process(erasure);
  const body = await response.json();

  expect(response.status).toBe(202);
  expect(body.owedSteps).toEqual([
    expect.stringMatching(
      /^STORAGE \(PENDING\): Stored files deleted; checked again after \d{4}-/,
    ),
  ]);
  fakeStorage.put(
    "upload-staging",
    `profile-images/avatars/${erasure.learnerId}/${randomUUID()}.png`,
    PDF_BYTES,
  );
  fakeStorage.put(
    "upload-staging",
    `documents/appointments/${erasure.appointmentId}/learner-x/${randomUUID()}.pdf`,
    PDF_BYTES,
  );
  const stranger = `documents/appointments/${randomUUID()}/learner-x/${randomUUID()}.pdf`;
  // The staging bucket outlives the database, so it can hold a folder no uuid names.
  const oldBooking = `documents/appointments/cm4k2x9a00001abcdefghijkl/learner-x/${randomUUID()}.pdf`;
  fakeStorage.put("upload-staging", stranger, PDF_BYTES);
  fakeStorage.put("upload-staging", oldBooking, PDF_BYTES);

  await letTheWindowClose(erasure);
  await retryModerationEnforcement();

  expect(fakeStorage.keys("upload-staging").sort()).toEqual(
    [stranger, oldBooking].sort(),
  );
  expect(await requestStatus(erasure)).toBe("COMPLETED");
});

it("spends no attempt while it waits, however often the request is processed or swept", async () => {
  const erasure = await seedLearnerErasure();
  for (let run = 0; run < 8; run++) {
    expect((await process(erasure)).status).toBe(202);
    await retryModerationEnforcement();
  }

  const { erasedAt } = await prisma.user.findUniqueOrThrow({
    where: { id: erasure.learnerId },
    select: { erasedAt: true },
  });
  expect(await storageStep(erasure)).toMatchObject({
    status: "PENDING",
    attempts: 0,
    nextRetryAt: new Date(erasedAt!.getTime() + 3 * HOUR),
  });
});

it("waits again when the closing pass finds a recording that appeared meanwhile", async () => {
  const erasure = await seedLearnerErasure();
  await process(erasure);
  await letTheWindowClose(erasure);
  const recording = await seedRecording(erasure, {
    status: "READY",
    streamRecordingId: `${randomUUID()}.mp4`,
  });

  await retryModerationEnforcement();

  expect(await requestStatus(erasure)).toBe("IN_PROGRESS");
  expect(await storageStep(erasure)).toMatchObject({
    status: "PENDING",
    attempts: 0,
  });
  expect(
    await prisma.recording.findUniqueOrThrow({
      where: { id: recording.id },
      select: { status: true },
    }),
  ).toEqual({ status: "EXPIRED" });
});

it("aborts the expert's running upload of the erased learner's session and tells the expert", async () => {
  const erasure = await seedLearnerErasure();
  const recordingId = randomUUID();
  const upload = await prisma.multipartUpload.create({
    data: {
      purpose: "SESSION_RECORDING",
      status: "ASSEMBLED",
      storageKey: `recordings/${recordingId}/upload-1.mp4`,
      r2UploadId: "u-1",
      sizeBytes: 4,
      partSizeBytes: 16 * 1024 * 1024,
      originalName: "session.mp4",
      uploadedById: erasure.hostId,
      occurrenceId: erasure.occurrenceId,
      recordingId,
      expiresAt: new Date(Date.now() + HOUR),
    },
  });
  mockR2.keys.add(upload.storageKey);

  await process(erasure);

  expect([...mockR2.keys]).toEqual([]);
  expect(
    await prisma.multipartUpload.findUniqueOrThrow({
      where: { id: upload.id },
      select: { status: true },
    }),
  ).toEqual({ status: "ABORTED" });
  expect(
    await prisma.notificationOutbox.count({
      where: { entityRef: `upload:${upload.id}` },
    }),
  ).toBe(1);
});

it("deletes a session document copy whose commit never wrote its row", async () => {
  const erasure = await seedLearnerErasure();
  const stranger = `appointments/${randomUUID()}/learner-x/${randomUUID()}.pdf`;
  fakeStorage.put("documents", stranger, PDF_BYTES);
  await process(erasure);
  // The copy lands after the first pass; the write that would have named it fails.
  fakeStorage.put(
    "documents",
    `appointments/${erasure.appointmentId}/learner-x/${randomUUID()}.pdf`,
    PDF_BYTES,
  );

  await letTheWindowClose(erasure);
  await retryModerationEnforcement();

  expect(fakeStorage.keys("documents")).toEqual([stranger]);
  expect(await requestStatus(erasure)).toBe("COMPLETED");
});

it("deletes a Stream recording left on the call a reopened room replaced", async () => {
  const erasure = await seedLearnerErasure();
  const reopened = `${erasure.streamCallId}-r1abc`;
  await prisma.meeting.update({
    where: { id: erasure.meetingId },
    data: { streamCallId: reopened },
  });
  mockStream.calls.set(erasure.occurrenceId, [erasure.streamCallId, reopened]);
  await process(erasure);
  mockStream.files.set(erasure.streamCallId, ["superseded.mp4"]);

  await letTheWindowClose(erasure);
  await retryModerationEnforcement();

  expect(mockStream.files.get(erasure.streamCallId)).toEqual([]);
  expect(await requestStatus(erasure)).toBe("COMPLETED");
});

it("keeps the step owed while the runtime cannot read R2, then deletes what an old recording left there", async () => {
  const erasure = await seedLearnerErasure();
  const recording = await seedRecording(erasure, {
    status: "READY",
    streamRecordingId: null,
  });
  await process(erasure);
  mockR2.keys.add(`recordings/${recording.id}/attempt-1.mp4`);

  mockR2.configured = false;
  await letTheWindowClose(erasure);
  await retryModerationEnforcement();

  expect(await requestStatus(erasure)).toBe("IN_PROGRESS");
  expect(await storageStep(erasure)).toMatchObject({ status: "RETRY" });

  mockR2.configured = true;
  await letTheWindowClose(erasure);
  // Removed long before the erasure: only listing its prefix can find the file.
  await prisma.recording.update({
    where: { id: recording.id },
    data: { removedAt: new Date("2026-01-01T00:00:00Z") },
  });
  await retryModerationEnforcement();

  expect([...mockR2.keys]).toEqual([]);
  expect(await requestStatus(erasure)).toBe("COMPLETED");
});

it("completes a request whose run stopped after its last step was sent", async () => {
  const erasure = await seedLearnerErasure();
  await process(erasure);
  const sent = {
    where: { erasureRequestId: erasure.requestId },
    data: { status: "SENT" as const, nextRetryAt: null },
  };
  await prisma.vendorErasureOutbox.updateMany(sent);
  await prisma.streamRevocationOutbox.updateMany(sent);

  await retryModerationEnforcement();

  expect(await requestStatus(erasure)).toBe("COMPLETED");
});

it("completes no request that has not been scrubbed yet", async () => {
  const erasure = await seedLearnerErasure();
  await prisma.erasureRequest.update({
    where: { id: erasure.requestId },
    data: { status: "IN_PROGRESS" },
  });

  await retryModerationEnforcement();

  expect(await requestStatus(erasure)).toBe("IN_PROGRESS");
});
