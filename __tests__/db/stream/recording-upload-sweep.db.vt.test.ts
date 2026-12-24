/**
 * Upload sessions on real Postgres: the one-live-per-session index arbitrates
 * two opens racing an expired session's reap, the appointment lock with the
 * pre-allocated recording id lets the sweep's verify lose cleanly to the route's,
 * an assembled upload lives by its own window, not its session TTL, and an
 * expired OPEN upload R2 already completed is promoted rather than reaped.
 */
import { describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { gate, seedHost } from "../booking/harness";
import { seedConsultationRoom } from "./harness-rooms.vt";

const FILE = await vi.hoisted(async () => {
  const { audio, concat, ftyp, moov, video } =
    await import("../../fixtures/mp4");
  return concat(ftyp(), moov(video(), audio()));
});
const r2State = vi.hoisted(() => {
  return {
    /** Both opens park in CreateMultipartUpload until the other arrives, after both reaped. */
    opensToMeet: 0,
    meet: null as (() => void) | null,
    met: Promise.resolve(),
    /** The sweep's HEAD of this key parks until the test opens the gate. */
    parkKey: null as string | null,
    park: null as ReturnType<typeof gate> | null,
    /** Uploads R2 completed before the session's CAS ran: ListParts says no such upload. */
    completedKeys: new Set<string>(),
    /** Uploads aborted at R2: ListParts says no such upload and no object was written. */
    abortedKeys: new Set<string>(),
    deletedKeys: [] as string[],
  };
});

vi.mock("../../../lib/storage/r2-client", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/storage/r2-client")>(
    "../../../lib/storage/r2-client",
  )),
  isR2Configured: () => true,
  createR2MultipartUpload: async () => {
    if (r2State.opensToMeet > 0) {
      r2State.opensToMeet -= 1;
      if (r2State.opensToMeet === 0) r2State.meet?.();
      await r2State.met;
    }
    return `r2-upload-${randomUUID()}`;
  },
  abortR2MultipartUpload: async ({ key }: { key: string }) => {
    r2State.abortedKeys.add(key);
    return { success: true };
  },
  deleteR2Object: async ({ key }: { key: string }) => {
    r2State.deletedKeys.push(key);
    return { success: true };
  },
  listR2MultipartParts: async ({ key }: { key: string }) => {
    if (!r2State.completedKeys.has(key) && !r2State.abortedKeys.has(key)) {
      return [];
    }
    const { R2NoSuchUploadError } = await vi.importActual<
      typeof import("../../../lib/storage/r2-client")
    >("../../../lib/storage/r2-client");
    throw new R2NoSuchUploadError(key);
  },
  listR2Keys: async () => ({ keys: [], truncated: false, objects: [] }),
  headR2Object: async ({ key }: { key: string }) => {
    if (key === r2State.parkKey && r2State.park) {
      r2State.parkKey = null;
      await r2State.park.park();
    }
    if (r2State.abortedKeys.has(key) && !r2State.completedKeys.has(key)) {
      return null;
    }
    return { contentLength: FILE.length, etag: '"etag"' };
  },
  getR2ObjectRange: async (o: { start: number; endInclusive: number }) =>
    FILE.slice(o.start, o.endInclusive + 1),
}));
vi.mock("../../../lib/stream/recording-handlers", () => ({
  stageAndSendRecordingReadyNotifications: async () => undefined,
}));
vi.mock("../../../lib/stream/recording-service", () => ({
  RecordingService: {
    getCallRecordingsFromStream: async () => ({
      status: "unavailable",
      error: "Stream is stubbed in the database tier",
    }),
  },
}));
vi.mock("../../../lib/stream/recording-stream-delete", () => ({
  deleteStreamRecordingCopy: async () => ({ success: true }),
}));

import prisma from "../../../lib/prisma";
import {
  findOwnUpload,
  recordingUploadKey,
} from "../../../lib/storage/multipart-upload";
import { expireRecordings } from "../../../lib/stream/recording-retention";
import {
  openRecordingUpload,
  verifyRecordingUpload,
} from "../../../lib/stream/recording-upload";

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const FINGERPRINT = "0123456789abcdef".repeat(4);

/** An ended 1:1 the host may upload to: recording on, its room ended, the learner's consent granted. */
async function seedUploadableSession() {
  const room = await seedConsultationRoom(3);
  await prisma.consultationPlan.update({
    where: { id: room.planId },
    data: { recordingEnabled: true },
  });
  await prisma.recordingConsent.create({
    data: {
      meetingId: room.meetingId,
      userId: room.learnerId,
      decision: "GRANTED",
      decidedAt: new Date(),
      noticeVersion: 2,
    },
  });
  return room;
}

async function seedUpload(
  occurrenceId: string,
  uploadedById: string,
  over: { status: "OPEN" | "ASSEMBLED"; expiresAt: Date },
) {
  const id = randomUUID();
  const recordingId = randomUUID();
  return prisma.multipartUpload.create({
    data: {
      id,
      purpose: "SESSION_RECORDING",
      storageKey: recordingUploadKey(recordingId, id),
      r2UploadId: `r2-upload-${id}`,
      sizeBytes: BigInt(FILE.length),
      partSizeBytes: 16 * 1024 * 1024,
      originalName: "session.mp4",
      uploadedById,
      occurrenceId,
      recordingId,
      ...over,
    },
  });
}

/** Backdates the row's last change, which the CAS to ASSEMBLED sets. */
const assembledAgo = (id: string, ms: number) =>
  prisma.$executeRaw`UPDATE "MultipartUpload"
    SET "updatedAt" = ${new Date(Date.now() - ms)} WHERE id = ${id}`;

const statusOf = async (id: string) =>
  (
    await prisma.multipartUpload.findUniqueOrThrow({
      where: { id },
      select: { status: true },
    })
  ).status;

const liveUploads = (occurrenceId: string) =>
  prisma.multipartUpload.findMany({
    where: { occurrenceId, status: { in: ["OPEN", "ASSEMBLED"] } },
    select: { id: true, status: true },
  });

describe("an expired upload at open", () => {
  it("two opens racing its reap leave one OPEN session and the expired one ABORTED", async () => {
    const room = await seedUploadableSession();
    const otherHost = await seedHost();
    const expired = await seedUpload(room.occurrenceId, otherHost.userId, {
      status: "OPEN",
      expiresAt: new Date(Date.now() - MIN),
    });
    r2State.opensToMeet = 2;
    r2State.met = new Promise<void>((resolve) => {
      r2State.meet = resolve;
    });
    const body = {
      occurrenceId: room.occurrenceId,
      originalName: "session.mp4",
      sizeBytes: FILE.length,
      attested: false,
      contentFingerprint: FINGERPRINT,
    };

    const outcomes = await Promise.all([
      openRecordingUpload(body, room.hostId, new Date()),
      openRecordingUpload(body, room.hostId, new Date()),
    ]);

    expect(outcomes.map((o) => o.kind).sort()).toEqual(["opened", "refused"]);
    expect(outcomes.find((o) => o.kind === "refused")).toMatchObject({
      code: "UPLOAD_IN_PROGRESS",
    });
    const live = await liveUploads(room.occurrenceId);
    expect(live).toHaveLength(1);
    expect(live[0].status).toBe("OPEN");
    expect(
      await prisma.multipartUpload.findUniqueOrThrow({
        where: { id: expired.id },
        select: { status: true },
      }),
    ).toEqual({ status: "ABORTED" });
  });

  it("an unexpired session still blocks", async () => {
    const room = await seedUploadableSession();
    const otherHost = await seedHost();
    const blocking = await seedUpload(room.occurrenceId, otherHost.userId, {
      status: "OPEN",
      expiresAt: new Date(Date.now() + 60 * MIN),
    });

    const outcome = await openRecordingUpload(
      {
        occurrenceId: room.occurrenceId,
        originalName: "session.mp4",
        sizeBytes: FILE.length,
        attested: false,
        contentFingerprint: FINGERPRINT,
      },
      room.hostId,
      new Date(),
    );

    expect(outcome).toMatchObject({
      kind: "refused",
      code: "UPLOAD_IN_PROGRESS",
    });
    expect(await liveUploads(room.occurrenceId)).toEqual([
      { id: blocking.id, status: "OPEN" },
    ]);
  });
});

describe("the sweep's verify of an assembled upload", () => {
  it("makes exactly one recording when the route's verify commits first", async () => {
    const room = await seedUploadableSession();
    const upload = await seedUpload(room.occurrenceId, room.hostId, {
      status: "ASSEMBLED",
      expiresAt: new Date(Date.now() + 60 * MIN),
    });
    // The browser went away after complete: no change for 20 minutes.
    await prisma.$executeRaw`UPDATE "MultipartUpload"
      SET "updatedAt" = now() - interval '20 minutes' WHERE id = ${upload.id}`;
    r2State.park = gate();
    r2State.parkKey = upload.storageKey;

    const sweep = expireRecordings();
    await r2State.park.arrived;
    const session = await findOwnUpload(prisma, upload.id, room.hostId);
    if (!session) throw new Error("seeded upload not found");
    const routed = await verifyRecordingUpload(session, room.hostId);
    r2State.park.open();
    const result = await sweep;

    expect(routed).toEqual({ kind: "done", recordingId: upload.recordingId });
    expect(
      await prisma.recording.count({ where: { id: upload.recordingId ?? "" } }),
    ).toBe(1);
    expect(
      await prisma.multipartUpload.findUniqueOrThrow({
        where: { id: upload.id },
        select: { status: true },
      }),
    ).toEqual({ status: "DONE" });
    // Under the lock the sweep's verify finds the route's DONE and answers that success.
    expect(result.uploadsVerified).toBe(1);
    expect(result.errors.filter((e) => e.includes(upload.id))).toEqual([]);
  });
});

describe("an assembled upload past its session TTL", () => {
  it("inside its window, still blocks a new open and answers its id to its uploader", async () => {
    const room = await seedUploadableSession();
    const upload = await seedUpload(room.occurrenceId, room.hostId, {
      status: "ASSEMBLED",
      expiresAt: new Date(Date.now() - MIN),
    });
    await assembledAgo(upload.id, 60 * MIN);

    const outcome = await openRecordingUpload(
      {
        occurrenceId: room.occurrenceId,
        originalName: "session.mp4",
        sizeBytes: FILE.length,
        attested: false,
        contentFingerprint: FINGERPRINT,
      },
      room.hostId,
      new Date(),
    );

    expect(outcome).toEqual({
      kind: "refused",
      code: "UPLOAD_IN_PROGRESS",
      uploadId: upload.id,
    });
    expect(await statusOf(upload.id)).toBe("ASSEMBLED");
  });

  it("inside its window, is verified by the sweep rather than aborted", async () => {
    const room = await seedUploadableSession();
    const upload = await seedUpload(room.occurrenceId, room.hostId, {
      status: "ASSEMBLED",
      expiresAt: new Date(Date.now() - MIN),
    });
    await assembledAgo(upload.id, 60 * MIN);

    await expireRecordings();

    expect(await statusOf(upload.id)).toBe("DONE");
    expect(
      await prisma.recording.count({ where: { id: upload.recordingId ?? "" } }),
    ).toBe(1);
  });

  it("assembled more than 3 days ago, is aborted by the sweep", async () => {
    const room = await seedUploadableSession();
    const upload = await seedUpload(room.occurrenceId, room.hostId, {
      status: "ASSEMBLED",
      expiresAt: new Date(Date.now() - 2 * DAY),
    });
    await assembledAgo(upload.id, 3 * DAY + 60 * MIN);

    await expireRecordings();

    expect(await statusOf(upload.id)).toBe("ABORTED");
  });
});

describe("an OPEN upload R2 completed before the invocation stopped", () => {
  it("is promoted by the sweep, not deleted, and verified by a later run", async () => {
    const room = await seedUploadableSession();
    const upload = await seedUpload(room.occurrenceId, room.hostId, {
      status: "OPEN",
      expiresAt: new Date(Date.now() - MIN),
    });
    r2State.completedKeys.add(upload.storageKey);

    await expireRecordings();

    expect(await statusOf(upload.id)).toBe("ASSEMBLED");
    expect(r2State.deletedKeys).not.toContain(upload.storageKey);

    // The next run, past the 10-minute rule.
    await assembledAgo(upload.id, 20 * MIN);
    await expireRecordings();

    expect(await statusOf(upload.id)).toBe("DONE");
    expect(
      await prisma.recording.count({ where: { id: upload.recordingId ?? "" } }),
    ).toBe(1);
    expect(r2State.deletedKeys).not.toContain(upload.storageKey);
  });
});
