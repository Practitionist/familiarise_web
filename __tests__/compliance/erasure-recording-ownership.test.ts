/** @vitest-environment node */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ErasureStatus, Prisma, RecordingStatus } from "@prisma/client";

const mockFindMany = vi.hoisted(() => vi.fn());
const mockUpdateMany = vi.hoisted(() => vi.fn());
const mockUpdateManyAndReturn = vi.hoisted(() => vi.fn());
const mockUpdate = vi.hoisted(() => vi.fn());
const mockFindUnique = vi.hoisted(() => vi.fn());
const mockRemoveObjects = vi.hoisted(() => vi.fn());
const mockErasureRequestUpdate = vi.hoisted(() => vi.fn());
const mockDeleteStreamCopy = vi.hoisted(() => vi.fn());
let mockRequestStatus: ErasureStatus;

// Digital product erasure has its own suite; these scrubs own no products.
// Profile files have their own suite (erasure-profile-files.test.ts); stubbed so no storage call is made.
vi.mock(
  "../../lib/compliance/erasure/profile-files",
  async () =>
    await vi.importActual<
      typeof import("../fixtures/profile-files-erasure-stub")
    >("../fixtures/profile-files-erasure-stub"),
);
vi.mock("../../lib/digital-products/erasure", () => ({
  scrubDigitalProductsTx: vi.fn(async () => []),
  purgeErasedCreatorFiles: vi.fn(async () => []),
}));
// The kept-records legs have their own database suite.
vi.mock(
  "../../lib/compliance/erasure/kept-records",
  async () =>
    await vi.importActual<typeof import("../fixtures/kept-records-stub")>(
      "../fixtures/kept-records-stub",
    ),
);
vi.mock("../../lib/compliance/erasure/own-words", () => ({
  clearBookingWords: vi.fn(async () => []),
}));
vi.mock("../../lib/prisma", () => {
  const db = {
    user: {
      findUnique: async () => ({
        id: "erased-user",
        erasedAt: new Date("2026-10-01"),
        pseudonymousId: "existing-pseudonym",
      }),
    },
    organization: { findMany: async () => [] },
    orgMembership: { findMany: async () => [] },
    expertPayout: { count: async () => 0 },
    expertEarnings: { count: async () => 0 },
    dispute: { count: async () => 0 },
    // The erased user hosts and holds no live booking.
    expertProfile: { findFirst: async () => null },
    consultation: { count: async () => 0 },
    mentorship: { count: async () => 0 },
    trial: { count: async () => 0 },
    appointment: { count: async () => 0 },
    opsActionLog: {
      create: async () => ({ id: "audit" }),
      updateMany: async () => ({ count: 1 }),
    },
    erasureRequest: {
      findFirst: async () => null,
      findUnique: async () => ({
        id: "erasure-request",
        userId: "erased-user",
        status: mockRequestStatus,
      }),
      update: (...args: unknown[]) => mockErasureRequestUpdate(...args),
      // No outbox step is owed here, so the conditional completion always matches.
      updateMany: async (...args: unknown[]) => {
        await mockErasureRequestUpdate(...args);
        return { count: 1 };
      },
    },
    vendorErasureOutbox: {
      updateMany: async () => ({ count: 0 }),
      findMany: async () => [],
    },
    streamRevocationOutbox: { findMany: async () => [] },
    recording: {
      findMany: (...args: unknown[]) => mockFindMany(...args),
      updateMany: (...args: unknown[]) => mockUpdateMany(...args),
      updateManyAndReturn: (...args: unknown[]) =>
        mockUpdateManyAndReturn(...args),
      update: (...args: unknown[]) => mockUpdate(...args),
      findUnique: (...args: unknown[]) => mockFindUnique(...args),
    },
    recordingConsent: { updateMany: async () => ({ count: 0 }) },
    // The erasure retry finds no aborted upload sessions to release.
    multipartUpload: {
      findMany: async () => [],
      updateManyAndReturn: async () => [],
    },
    meetingPresence: { updateMany: async () => ({ count: 0 }) },
    // A repeated scrub marks the person's chats again.
    chatChannelDirtyMark: { createMany: async () => ({ count: 1 }) },
  };
  // A completion is one transaction on the same double.
  const $transaction = (fn: (tx: typeof db) => unknown) => fn(db);
  return { __esModule: true, default: { ...db, $transaction } };
});
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../lib/auth-helpers", () => ({
  requireBackofficeSurface: async () => ({
    session: {
      user: { id: "admin", role: "ADMIN" },
      session: { createdAt: new Date() },
    },
  }),
}));
vi.mock("../../lib/novu/client", () => ({ isNovuConfigured: () => true }));
vi.mock("../../lib/novu/subscriber", () => ({
  deleteSubscriber: async () => true,
}));
vi.mock("../../lib/documents/document-erasure", () => ({
  eraseUserSessionDocuments: async () => [],
}));
vi.mock("../../lib/support/erasure", () => ({
  supportAttachmentPaths: async () => [],
  removeSupportAttachmentObjects: async () => [],
}));
vi.mock("../../lib/stream-logger", () => ({
  streamLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../../lib/observability/report", () => ({
  reportSentryError: vi.fn(),
  reportSentryMessage: vi.fn(),
}));
vi.mock("../../lib/cron/with-cron-lock", () => ({
  withCronLock: (_job: string, _opts: unknown, run: () => unknown) => run(),
  readJobCheckpoint: () => Promise.resolve(null),
}));
vi.mock("../../lib/storage/r2-client", () => ({
  deleteR2Object: vi.fn(),
  streamMultipartToR2: vi.fn(),
  headR2Object: vi.fn(),
  isR2Configured: () => true,
  listR2Keys: vi.fn(),
}));
vi.mock("../../lib/stream/recording-stream-delete", () => ({
  deleteStreamRecordingCopy: (...args: unknown[]) =>
    mockDeleteStreamCopy(...args),
}));
vi.mock("../../lib/supabase-storage-core", () => ({
  removeObjects: (...args: unknown[]) => mockRemoveObjects(...args),
  adminStorage: vi.fn(),
}));

import prisma from "../../lib/prisma";
import { POST } from "../../app/api/admin/erasure-requests/[id]/process/route";
import { eraseRequest } from "../fixtures/erasure-door";
import { scrubUser } from "../../lib/compliance/erasure/scrub-user";
import { expireRecordings } from "../../lib/stream/recording-retention";
import { transferRecording } from "../../lib/stream/recording-transfer-service";
import {
  deleteR2Object,
  headR2Object,
  listR2Keys,
  streamMultipartToR2,
} from "../../lib/storage/r2-client";

type Row = {
  id: string;
  status: RecordingStatus;
  storagePath: string | null;
  recordingUrl: string;
  streamCallId: string | null;
  streamRecordingId: string | null;
  transferAttempts: number;
  updatedAt: Date;
};

let row: Row;
let objects: Set<string>;
let afterSelection: () => Promise<void>;

function deferred() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function applyData(data: Prisma.RecordingUpdateManyMutationInput) {
  if (typeof data.status === "string") row.status = data.status;
  if (typeof data.recordingUrl === "string")
    row.recordingUrl = data.recordingUrl;
  if (typeof data.storagePath === "string" || data.storagePath === null)
    row.storagePath = data.storagePath;
  if (
    typeof data.streamRecordingId === "string" ||
    data.streamRecordingId === null
  )
    row.streamRecordingId = data.streamRecordingId;
  if (typeof data.transferAttempts === "number") {
    row.transferAttempts = data.transferAttempts;
  } else if (data.transferAttempts) {
    if (typeof data.transferAttempts.set === "number")
      row.transferAttempts = data.transferAttempts.set;
    if (typeof data.transferAttempts.increment === "number")
      row.transferAttempts += data.transferAttempts.increment;
  }
  const updatedAt = data.updatedAt;
  if (updatedAt instanceof Date) row.updatedAt = updatedAt;
  else if (typeof updatedAt === "string") row.updatedAt = new Date(updatedAt);
  else if (updatedAt?.set instanceof Date) row.updatedAt = updatedAt.set;
  else if (typeof updatedAt?.set === "string")
    row.updatedAt = new Date(updatedAt.set);
  else
    row.updatedAt = new Date(Math.max(Date.now(), row.updatedAt.getTime() + 1));
}

function matches(where: Prisma.RecordingWhereInput = {}) {
  if (Array.isArray(where.OR) && !where.OR.some(matches)) return false;
  if (typeof where.id === "string" && where.id !== row.id) return false;
  if (
    typeof where.transferAttempts === "number" &&
    where.transferAttempts !== row.transferAttempts
  )
    return false;
  if (
    where.updatedAt instanceof Date &&
    where.updatedAt.getTime() !== row.updatedAt.getTime()
  )
    return false;
  if (typeof where.status === "string" && where.status !== row.status)
    return false;
  if (
    typeof where.status === "object" &&
    Array.isArray(where.status.in) &&
    !where.status.in.includes(row.status)
  )
    return false;
  if (
    typeof where.status === "object" &&
    Array.isArray(where.status.notIn) &&
    where.status.notIn.includes(row.status)
  )
    return false;
  if (
    typeof where.status === "object" &&
    typeof where.status.not === "string" &&
    where.status.not === row.status
  )
    return false;
  if (
    typeof where.storagePath === "object" &&
    where.storagePath?.not === null &&
    row.storagePath === null
  )
    return false;
  if (
    (typeof where.storagePath === "string" || where.storagePath === null) &&
    where.storagePath !== row.storagePath
  )
    return false;
  if (
    typeof where.streamRecordingId === "object" &&
    where.streamRecordingId?.not === null &&
    row.streamRecordingId === null
  )
    return false;
  if (
    (typeof where.streamRecordingId === "string" ||
      where.streamRecordingId === null) &&
    where.streamRecordingId !== row.streamRecordingId
  )
    return false;
  return true;
}

beforeEach(() => {
  vi.clearAllMocks();
  row = {
    id: "recording-one",
    status: "READY",
    storagePath: null,
    recordingUrl: "https://video.cloudfront.net/immutable-source.mp4",
    streamCallId: null,
    streamRecordingId: "immutable-source.mp4",
    transferAttempts: 0,
    updatedAt: new Date("2026-10-01T00:00:00.000Z"),
  };
  objects = new Set();
  afterSelection = async () => {};
  mockRequestStatus = "PENDING";
  mockErasureRequestUpdate.mockImplementation(
    async ({ data }: Prisma.ErasureRequestUpdateArgs) => {
      if (typeof data.status === "string") mockRequestStatus = data.status;
      return {};
    },
  );
  mockFindMany.mockImplementation(
    async ({ where }: Prisma.RecordingFindManyArgs) => {
      // Erasure's 1:1 selection is the only read scoped by the meeting's appointment.
      if (where?.meeting) {
        const selected = matches(where) ? [{ ...row }] : [];
        await afterSelection();
        return selected;
      }
      return where?.status === "EXPIRED" && matches(where) && row.storagePath
        ? [{ ...row }]
        : [];
    },
  );
  mockUpdateManyAndReturn.mockImplementation(
    async ({ where, data }: Prisma.RecordingUpdateManyAndReturnArgs) => {
      if (!matches(where)) return [];
      applyData(data);
      return [{ ...row }];
    },
  );
  mockUpdateMany.mockImplementation(
    async ({ where, data }: Prisma.RecordingUpdateManyArgs) => {
      if (!matches(where)) return { count: 0 };
      applyData(data);
      return { count: 1 };
    },
  );
  mockUpdate.mockImplementation(
    async ({ data }: Prisma.RecordingUpdateArgs) => {
      applyData(data);
      return { ...row };
    },
  );
  mockFindUnique.mockImplementation(async function () {
    return { ...row };
  });
  vi.mocked(deleteR2Object, { deep: true }).mockImplementation(
    async ({ key }) => {
      objects.delete(key);
      return { success: true };
    },
  );
  vi.mocked(listR2Keys, { deep: true }).mockImplementation(async function ({
    prefix,
  }) {
    return {
      keys: [...objects].filter((key) => key.startsWith(prefix)),
      truncated: false,
      objects: [],
    };
  });
  vi.mocked(streamMultipartToR2, { deep: true }).mockImplementation(
    async ({ key }) => {
      objects.add(key);
      return { key, size: 4, parts: 1 };
    },
  );
  vi.mocked(headR2Object, { deep: true }).mockResolvedValue({
    contentLength: 4,
  });
  mockRemoveObjects.mockResolvedValue(true);
  mockDeleteStreamCopy.mockResolvedValue({ success: true });
  vi.spyOn(global, "fetch").mockResolvedValue(
    new Response("copy", {
      headers: { "content-length": "4", "content-type": "video/mp4" },
    }),
  );
});

afterEach(() => vi.restoreAllMocks());

async function pauseCopyAtHead() {
  const arrived = deferred();
  const resume = deferred();
  vi.mocked(headR2Object, { deep: true }).mockImplementationOnce(async () => {
    arrived.resolve();
    await resume.promise;
    return { contentLength: 4 };
  });
  const copy = transferRecording(row.id);
  await arrived.promise;
  return { copy, resume };
}

it("deletes the published attempt when transfer wins after erasure selection", async () => {
  const { copy, resume } = await pauseCopyAtHead();
  const selected = deferred();
  const resumeSelection = deferred();
  afterSelection = async () => {
    selected.resolve();
    await resumeSelection.promise;
  };
  const erasure = scrubUser(prisma, "erased-user");
  try {
    await selected.promise;
    resume.resolve();
    expect(await copy).toEqual({ status: "copied" });
    const publishedPath = row.storagePath;
    expect(publishedPath).toBe("recordings/recording-one/attempt-1.mp4");
    resumeSelection.resolve();
    expect((await erasure).vendorFailures).toEqual([]);
    expect(deleteR2Object).toHaveBeenCalledWith({ key: publishedPath });
    expect(objects.size).toBe(0);
    expect(row).toMatchObject({ status: "EXPIRED", storagePath: null });
  } finally {
    resume.resolve();
    resumeSelection.resolve();
    await Promise.allSettled([copy, erasure]);
  }
});

it("prevents publication when erasure expires a copy still waiting at HEAD", async () => {
  const { copy, resume } = await pauseCopyAtHead();
  try {
    expect((await scrubUser(prisma, "erased-user")).vendorFailures).toEqual([]);
    expect(row.status).toBe("EXPIRED");
    resume.resolve();
    expect(await copy).toEqual({ status: "skipped" });
    expect(objects.size).toBe(0);
    expect(row.storagePath).toBeNull();
    expect(row.streamRecordingId).toBeNull();
  } finally {
    resume.resolve();
    await Promise.allSettled([copy]);
  }
});

it("leaves failed erasure pointers for the real expiry entry to retry", async () => {
  row.status = "AVAILABLE";
  row.storagePath = "recordings/recording-one/attempt-1.mp4";
  objects.add(row.storagePath);
  vi.mocked(deleteR2Object, { deep: true }).mockResolvedValueOnce({
    success: false,
    error: "temporary storage outage",
  });
  const first = await scrubUser(prisma, "erased-user");
  expect(first.vendorFailures).toEqual([
    expect.stringContaining("recording_storage:recording-one"),
  ]);
  expect(row).toMatchObject({
    status: "EXPIRED",
    storagePath: "recordings/recording-one/attempt-1.mp4",
  });
  const retry = await expireRecordings({ limit: 1 });
  expect(retry).toMatchObject({ success: true, cleaned: 1, expired: 0 });
  expect(deleteR2Object).toHaveBeenCalledTimes(2);
  expect(objects.size).toBe(0);
  expect(row.storagePath).toBeNull();
  expect(row.streamRecordingId).toBeNull();
});

it("keeps the admin request open until a failed expired asset is deleted on retry", async () => {
  row.status = "AVAILABLE";
  row.storagePath = "recordings/recording-one/attempt-1.mp4";
  objects.add(row.storagePath);
  vi.mocked(deleteR2Object, { deep: true }).mockResolvedValue({
    success: false,
    error: "temporary storage outage",
  });
  const process = () =>
    POST(eraseRequest("0193a8b2-0000-7000-8000-0000000000e1"), {
      params: Promise.resolve({ id: "0193a8b2-0000-7000-8000-0000000000e1" }),
    });

  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await process();
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({
      status: "IN_PROGRESS",
      vendorFailures: [
        expect.stringContaining("recording_storage:recording-one"),
      ],
    });
    expect(mockRequestStatus).toBe("IN_PROGRESS");
    expect(row).toMatchObject({
      status: "EXPIRED",
      storagePath: "recordings/recording-one/attempt-1.mp4",
    });
  }
  vi.mocked(deleteR2Object, { deep: true }).mockImplementation(
    async ({ key }) => {
      objects.delete(key);
      return { success: true };
    },
  );
  expect((await process()).status).toBe(200);
  expect(mockRequestStatus).toBe("COMPLETED");
  expect(row.storagePath).toBeNull();
  expect(objects.size).toBe(0);
  expect(deleteR2Object).toHaveBeenCalledTimes(3);
  expect(mockUpdateManyAndReturn).toHaveBeenLastCalledWith(
    // The row was already EXPIRED, so the retry claim re-captures it without restamping removal.
    expect.objectContaining({ data: { recordingUrl: null } }),
  );
});

it("accepts expiry clearing the same pointers while erasure waits for deletion", async () => {
  row.status = "AVAILABLE";
  row.storagePath = "recordings/recording-one/attempt-1.mp4";
  objects.add(row.storagePath);
  const deleting = deferred();
  const resumeDelete = deferred();
  vi.mocked(deleteR2Object, { deep: true }).mockImplementationOnce(
    async ({ key }) => {
      deleting.resolve();
      await resumeDelete.promise;
      objects.delete(key);
      return { success: true };
    },
  );

  const erasure = scrubUser(prisma, "erased-user");
  try {
    await deleting.promise;
    expect(await expireRecordings({ limit: 1 })).toMatchObject({
      success: true,
      cleaned: 1,
    });
    resumeDelete.resolve();
    expect((await erasure).vendorFailures).toEqual([]);
    expect(row).toMatchObject({ status: "EXPIRED", storagePath: null });
    expect(objects.size).toBe(0);
  } finally {
    resumeDelete.resolve();
    await Promise.allSettled([erasure]);
  }
});

it("does not clear a pointer that changes while vendor deletion is pending", async () => {
  row.status = "AVAILABLE";
  row.storagePath = "old.mp4";
  vi.mocked(deleteR2Object, { deep: true }).mockImplementationOnce(async () => {
    row.storagePath = "replacement.mp4";
    return { success: true };
  });

  expect((await scrubUser(prisma, "erased-user")).vendorFailures).toHaveLength(
    1,
  );
  expect(row.storagePath).toBe("replacement.mp4");
});

it("re-drives a Stream copy left on an expired row with no storage pointers", async () => {
  row.status = "EXPIRED";
  row.recordingUrl = "";
  row.streamCallId = "call-one";

  expect((await scrubUser(prisma, "erased-user")).vendorFailures).toEqual([]);
  expect(mockDeleteStreamCopy).toHaveBeenCalledWith(
    expect.objectContaining({
      streamCallId: "call-one",
      streamRecordingId: "immutable-source.mp4",
    }),
  );
  expect(row).toMatchObject({ status: "EXPIRED", streamRecordingId: null });
});

it("claims the row before a failed Stream delete and keeps its pointers", async () => {
  row.status = "AVAILABLE";
  row.storagePath = "recordings/recording-one/attempt-1.mp4";
  row.streamCallId = "call-one";
  mockDeleteStreamCopy.mockResolvedValueOnce({ success: false });

  expect((await scrubUser(prisma, "erased-user")).vendorFailures).toEqual([
    expect.stringContaining("recording_storage:recording-one"),
  ]);
  expect(mockUpdateManyAndReturn.mock.invocationCallOrder[0]).toBeLessThan(
    mockDeleteStreamCopy.mock.invocationCallOrder[0],
  );
  expect(row).toMatchObject({
    status: "EXPIRED",
    storagePath: "recordings/recording-one/attempt-1.mp4",
    streamRecordingId: "immutable-source.mp4",
  });
});
