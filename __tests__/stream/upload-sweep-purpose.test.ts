/**
 * @vitest-environment node
 */

/**
 * Recording and product upload sessions share one table and one session
 * module, but each sweep owns its own: an expire-recordings run touches only
 * SESSION_RECORDING sessions (a live or expired PRODUCT_ASSET session and its
 * storage are left to the digital-products sweep), and aborting a session
 * releases its storage in the bucket of its purpose.
 */

import { beforeEach, expect, it, vi } from "vitest";
type Row = {
  id: string;
  purpose: "SESSION_RECORDING" | "PRODUCT_ASSET";
  status: string;
  storageKey: string;
  r2UploadId: string;
  sizeBytes: number;
  partSizeBytes: number;
  originalName: string;
  occurrenceId: string | null;
  recordingId: string | null;
  productAssetId: string | null;
  uploadedById: string | null;
  rejectReason: string | null;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
};
type Cond = unknown;
const mockRows: Row[] = vi.hoisted(() => []);

/** The where shapes the session module and the sweep arms use. */
function mockMatch(row: Row, where: Record<string, Cond>): boolean {
  return Object.entries(where).every(([key, cond]) => {
    if (cond === undefined) return true;
    const value = (row as unknown as Record<string, unknown>)[key];
    if (cond && typeof cond === "object" && !(cond instanceof Date)) {
      const c = cond as { in?: unknown[]; lte?: Date; lt?: Date; gt?: Date };
      if (c.in && !c.in.includes(value)) return false;
      if (c.lte && !((value as Date) <= c.lte)) return false;
      if (c.lt && !((value as Date) < c.lt)) return false;
      if (c.gt && !((value as Date) > c.gt)) return false;
      return true;
    }
    return value === cond;
  });
}

vi.mock("@/lib/prisma", () => {
  const multipartUpload = {
    findMany: async ({
      where,
      take,
    }: {
      where: Record<string, Cond>;
      take?: number;
    }) => mockRows.filter((r) => mockMatch(r, where)).slice(0, take),
    updateMany: async ({
      where,
      data,
    }: {
      where: Record<string, Cond>;
      data: Partial<Row>;
    }) => {
      const hits = mockRows.filter((r) => mockMatch(r, where));
      hits.forEach((r) => Object.assign(r, data));
      return { count: hits.length };
    },
    deleteMany: async ({ where }: { where: Record<string, Cond> }) => {
      const gone = mockRows.filter((r) => mockMatch(r, where));
      for (const r of gone) mockRows.splice(mockRows.indexOf(r), 1);
      return { count: gone.length };
    },
  };
  const client = {
    organization: { findMany: async () => [] },
    recording: {
      findMany: async ({ where }: { where: { storagePath?: object } }) =>
        where.storagePath
          ? [{ storagePath: "recordings/r-x/composite.mp4" }]
          : [],
      updateMany: async () => ({ count: 0 }),
    },
    multipartUpload,
    $transaction: (fn: (tx: unknown) => unknown) => fn(client),
  };
  return { __esModule: true, default: client };
});
vi.mock("@/lib/cron/with-cron-lock", () => ({
  readJobCheckpoint: async () => null,
  withCronLock: (_job: string, _opts: unknown, fn: () => unknown) => fn(),
}));
vi.mock("@/lib/observability/report", () => ({
  reportSentryMessage: vi.fn(),
  reportSentryError: vi.fn(),
}));
vi.mock("@/lib/stream/recording-storage", () => ({
  deleteRecordingAssets: vi.fn(),
}));
vi.mock("@/lib/stream/recording-stream-delete", () => ({
  deleteStreamRecordingCopy: vi.fn(async function () {
    return { success: true };
  }),
}));
vi.mock("@/lib/stream/recording-upload", () => ({
  verifyRecordingUpload: vi.fn(async function () {
    return { kind: "closed" };
  }),
}));

// Every r2-client call these paths can make, so no run reaches R2.
const mockR2 = vi.hoisted(() => ({
  /** Upload ids R2 no longer holds; ListParts answers NoSuchUpload for them. */
  closed: new Set<string>(),
  abort: vi.fn(
    async (o: { key: string; uploadId: string; bucket?: string }) => {
      mockR2.closed.add(o.uploadId);
      return { success: true };
    },
  ),
  remove: vi.fn(async function (_o: { key: string; bucket?: string }) {
    return {
      success: true,
    };
  }),
  list: vi.fn(async function (_o: { prefix: string; bucket?: string }) {
    return {
      keys: [] as string[],
      truncated: false,
      objects: [] as { key: string; lastModified: Date | null }[],
    };
  }),
}));
vi.mock("@/lib/storage/r2-client", () => {
  class R2NoSuchUploadError extends Error {}
  return {
    R2NoSuchUploadError,
    isR2Configured: () => true,
    abortR2MultipartUpload: (o: {
      key: string;
      uploadId: string;
      bucket?: string;
    }) => mockR2.abort(o),
    deleteR2Object: (o: { key: string; bucket?: string }) => mockR2.remove(o),
    listR2Keys: (o: { prefix: string; bucket?: string }) => mockR2.list(o),
    headR2Object: vi.fn(async () => null),
    listR2MultipartParts: async (o: { key: string; uploadId: string }) => {
      if (mockR2.closed.has(o.uploadId)) throw new R2NoSuchUploadError(o.key);
      return [];
    },
    completeR2MultipartUpload: vi.fn(async () => undefined),
    createR2PresignedUploadPartUrl: vi.fn(() => "https://r2/part"),
  };
});

import { expireRecordings } from "@/lib/stream/recording-retention";
import {
  abortUploadWhere,
  reapExpiredUpload,
} from "@/lib/storage/multipart-upload";

const HOUR = 60 * 60_000;
const ago = (ms: number) => new Date(Date.now() - ms);
const row = (id: string, over: Partial<Row>): Row => ({
  id,
  purpose: "SESSION_RECORDING",
  status: "OPEN",
  storageKey: `recordings/r-${id}/upload-${id}.mp4`,
  r2UploadId: `u-${id}`,
  sizeBytes: 100,
  partSizeBytes: 16 * 1024 * 1024,
  originalName: "s.mp4",
  occurrenceId: "occ-1",
  recordingId: `r-${id}`,
  productAssetId: null,
  uploadedById: "host-1",
  rejectReason: null,
  expiresAt: ago(HOUR),
  createdAt: ago(48 * HOUR),
  updatedAt: ago(48 * HOUR),
  ...over,
});
const product = (id: string, over: Partial<Row>) =>
  row(id, {
    purpose: "PRODUCT_ASSET",
    storageKey: `products/dp_1/as_${id}/as_${id}.mp4`,
    occurrenceId: null,
    recordingId: null,
    productAssetId: `as_${id}`,
    ...over,
  });

beforeEach(() => {
  vi.clearAllMocks();
  mockRows.length = 0;
  mockR2.closed.clear();
  process.env.R2_DIGITAL_PRODUCTS_BUCKET = "digital-products";
});

it("leaves OPEN, expired, assembled and settled product sessions and their storage to the products sweep", async () => {
  mockRows.push(
    row("rec_expired", {}),
    product("p_open", { expiresAt: new Date(Date.now() + HOUR) }),
    product("p_expired", {}),
    product("p_assembled", {
      status: "ASSEMBLED",
      expiresAt: new Date(Date.now() + HOUR),
      uploadedById: null,
    }),
    product("p_aborted", { status: "ABORTED" }),
  );
  const before = mockRows
    .filter((r) => r.purpose === "PRODUCT_ASSET")
    .map((r) => ({ ...r }));

  await expireRecordings();

  // The recording session was reaped in the recordings bucket, then its settled row deleted.
  expect(mockRows.find((r) => r.id === "rec_expired")).toBeUndefined();
  expect(mockR2.abort).toHaveBeenCalledWith(
    expect.objectContaining({
      key: "recordings/r-rec_expired/upload-rec_expired.mp4",
    }),
  );
  // Product sessions: same rows, same statuses, and nothing sent to R2 for them.
  expect(mockRows.filter((r) => r.purpose === "PRODUCT_ASSET")).toEqual(before);
  const touched = [...mockR2.abort.mock.calls, ...mockR2.remove.mock.calls].map(
    ([o]) => o,
  );
  expect(touched.every((o) => o.key.startsWith("recordings/"))).toBe(true);
  expect(touched.some((o) => o.bucket === "digital-products")).toBe(false);
  // The orphan page lists only `recordings/`, in the recordings bucket.
  expect(mockR2.list).toHaveBeenCalledWith(
    expect.objectContaining({ prefix: "recordings/" }),
  );
  expect(mockR2.list.mock.calls.every(([o]) => o.bucket === undefined)).toBe(
    true,
  );
});

it("releases an aborted session's storage in the bucket of its purpose", async () => {
  const productSession = product("p1", { status: "OPEN" });
  const recordingSession = row("r1", { status: "ASSEMBLED" });
  mockRows.push(productSession, recordingSession);

  expect(
    await abortUploadWhere(productSession, { status: { in: ["OPEN"] } }),
  ).toEqual({ aborted: true, failures: [] });
  expect(mockR2.abort).toHaveBeenLastCalledWith(
    expect.objectContaining({
      key: productSession.storageKey,
      uploadId: "u-p1",
      bucket: "digital-products",
    }),
  );
  expect(mockR2.remove).toHaveBeenLastCalledWith(
    expect.objectContaining({
      key: productSession.storageKey,
      bucket: "digital-products",
    }),
  );

  expect(
    await abortUploadWhere(recordingSession, { status: "ASSEMBLED" }),
  ).toEqual({ aborted: true, failures: [] });
  expect(mockR2.abort).toHaveBeenLastCalledWith(
    expect.objectContaining({
      key: recordingSession.storageKey,
      bucket: undefined,
    }),
  );
});

it("reaps an expired recording session in the recordings bucket, and never a product session", async () => {
  const expiredProduct = product("p2", {});
  const expiredRecording = row("r2", {});
  mockRows.push(expiredProduct, expiredRecording);

  expect(await reapExpiredUpload(expiredProduct, new Date())).toEqual({
    aborted: false,
    failures: [],
  });
  expect(expiredProduct.status).toBe("OPEN");
  expect(mockR2.abort).not.toHaveBeenCalled();

  expect(await reapExpiredUpload(expiredRecording, new Date())).toEqual({
    aborted: true,
    failures: [],
  });
  expect(mockR2.abort).toHaveBeenCalledWith(
    expect.objectContaining({
      key: expiredRecording.storageKey,
      bucket: undefined,
    }),
  );
});
