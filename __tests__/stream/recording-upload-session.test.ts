/**
 * @vitest-environment node
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const r2 = vi.hoisted(() => ({
  listR2MultipartParts: vi.fn(),
  completeR2MultipartUpload: vi.fn(),
  headR2Object: vi.fn(),
  abortR2MultipartUpload: vi.fn(async function () {
    return { success: true };
  }),
  deleteR2Object: vi.fn(async function () {
    return { success: true };
  }),
  createR2PresignedUploadPartUrl: vi.fn(
    (o: { partNumber: number; contentLength: number }) =>
      `https://r2/part?n=${o.partNumber}&len=${o.contentLength}`,
  ),
}));
vi.mock("@/lib/storage/r2-client", async () => {
  const actual = await vi.importActual<
    typeof import("@/lib/storage/r2-client")
  >("@/lib/storage/r2-client");
  const lazy =
    (name: keyof typeof r2) =>
    (...a: unknown[]) =>
      (r2[name] as (...x: unknown[]) => unknown)(...a);
  return {
    ...actual,
    listR2MultipartParts: lazy("listR2MultipartParts"),
    completeR2MultipartUpload: lazy("completeR2MultipartUpload"),
    headR2Object: lazy("headR2Object"),
    abortR2MultipartUpload: lazy("abortR2MultipartUpload"),
    deleteR2Object: lazy("deleteR2Object"),
    createR2PresignedUploadPartUrl: lazy("createR2PresignedUploadPartUrl"),
  };
});
vi.mock("@/lib/observability/report", () => ({
  reportSentryError: vi.fn(),
}));

/** One in-memory session row; updateMany applies its CAS to it. */
const store: {
  row: {
    id: string;
    status: string;
    uploadedById: string | null;
    productAssetId?: string | null;
    rejectReason?: string;
  };
} = vi.hoisted(() => ({
  row: { id: "s-1", status: "OPEN", uploadedById: "host-1" },
}));
type Where = {
  id: string;
  status: string | { in: string[] };
  uploadedById?: string | null;
  productAssetId?: string | null;
};
const matches = vi.hoisted(
  () => (w: Where) =>
    w.id === store.row.id &&
    (typeof w.status === "string"
      ? w.status === store.row.status
      : w.status.in.includes(store.row.status)) &&
    (w.uploadedById === undefined ||
      w.uploadedById === store.row.uploadedById) &&
    (w.productAssetId === undefined ||
      w.productAssetId === store.row.productAssetId),
);
const updateMany = vi.hoisted(() =>
  vi.fn(async ({ where, data }: { where: Where; data: { status: string } }) => {
    if (!matches(where)) return { count: 0 };
    Object.assign(store.row, data);
    return { count: 1 };
  }),
);
vi.mock("@/lib/prisma", () => {
  const client = {
    multipartUpload: {
      updateMany: (a: never) => updateMany(a),
      findUnique: async () => ({ status: store.row.status }),
    },
    $transaction: (fn: (tx: unknown) => unknown) => fn(client),
  };
  return { __esModule: true, default: client };
});

import { R2NoSuchUploadError } from "@/lib/storage/r2-client";
import {
  cancelUpload,
  completeUpload,
  partLengthOf,
  presignUploadParts,
  rejectUpload,
  type UploadSession,
} from "@/lib/storage/multipart-upload";

const MiB = 1024 * 1024;
const now = new Date("2026-11-29T10:00:00Z");
const session = (over: Partial<UploadSession> = {}): UploadSession => ({
  id: "s-1",
  purpose: "SESSION_RECORDING",
  status: "OPEN",
  storageKey: "recordings/r-1/upload-s-1.mp4",
  r2UploadId: "u-1",
  sizeBytes: 40 * MiB,
  partSizeBytes: 16 * MiB,
  originalName: "talk.mp4",
  occurrenceId: "occ-1",
  recordingId: "r-1",
  productAssetId: null,
  uploadedById: "host-1",
  rejectReason: null,
  contentFingerprint: null,
  expiresAt: new Date(now.getTime() + 60_000),
  createdAt: now,
  ...over,
});
const fullParts = () => [
  { partNumber: 1, size: 16 * MiB, etag: "a" },
  { partNumber: 2, size: 16 * MiB, etag: "b" },
  { partNumber: 3, size: 8 * MiB, etag: "c" },
];

beforeEach(() => {
  vi.clearAllMocks();
  store.row = { id: "s-1", status: "OPEN", uploadedById: "host-1" };
});

describe("parts", () => {
  it("signs every part at its exact length, the last one holding the rest", () => {
    expect(partLengthOf(session(), 1)).toBe(16 * MiB);
    expect(partLengthOf(session(), 3)).toBe(8 * MiB);
    expect(presignUploadParts(session(), [3], now)[0]!.url).toContain(
      `len=${8 * MiB}`,
    );
  });
});

describe("complete", () => {
  it("assembles when R2 holds every part at its size, OPEN → ASSEMBLED", async () => {
    r2.listR2MultipartParts.mockResolvedValue(fullParts());
    await expect(completeUpload(session(), now)).resolves.toEqual({
      kind: "assembled",
    });
    expect(r2.completeR2MultipartUpload).toHaveBeenCalledWith(
      expect.objectContaining({
        parts: [
          { partNumber: 1, etag: "a" },
          { partNumber: 2, etag: "b" },
          { partNumber: 3, etag: "c" },
        ],
      }),
    );
    expect(store.row.status).toBe("ASSEMBLED");
  });

  it("names the missing parts, counting a part of the wrong size as missing", async () => {
    r2.listR2MultipartParts.mockResolvedValue([
      fullParts()[0],
      { partNumber: 2, size: 1, etag: "x" },
    ]);
    await expect(completeUpload(session(), now)).resolves.toEqual({
      kind: "incomplete",
      missingPartNumbers: [2, 3],
    });
    expect(r2.completeR2MultipartUpload).not.toHaveBeenCalled();
    expect(store.row.status).toBe("OPEN");
  });

  it("is idempotent: a second complete on an ASSEMBLED session calls R2 nothing", async () => {
    store.row.status = "ASSEMBLED";
    await expect(
      completeUpload(session({ status: "ASSEMBLED" }), now),
    ).resolves.toEqual({ kind: "assembled" });
    expect(r2.listR2MultipartParts).not.toHaveBeenCalled();
  });

  it("racing completes both answer assembled; only one CAS writes", async () => {
    r2.listR2MultipartParts.mockResolvedValue(fullParts());
    const [a, b] = await Promise.all([
      completeUpload(session(), now),
      completeUpload(session(), now),
    ]);
    expect(a).toEqual({ kind: "assembled" });
    expect(b).toEqual({ kind: "assembled" });
    const writes = await Promise.all(
      updateMany.mock.results.map((r) => r.value),
    );
    expect(writes.filter((w) => w.count === 1)).toHaveLength(1);
  });

  it("treats NoSuchUpload with the object present at the declared size as a replayed complete", async () => {
    r2.listR2MultipartParts.mockRejectedValue(new R2NoSuchUploadError("k"));
    r2.headR2Object.mockResolvedValue({ contentLength: 40 * MiB });
    await expect(completeUpload(session(), now)).resolves.toEqual({
      kind: "assembled",
    });
    expect(store.row.status).toBe("ASSEMBLED");
  });

  it("aborts the session when R2 holds neither the upload nor the object", async () => {
    r2.listR2MultipartParts.mockRejectedValue(new R2NoSuchUploadError("k"));
    r2.headR2Object.mockResolvedValue(null);
    await expect(completeUpload(session(), now)).resolves.toEqual({
      kind: "expired",
    });
    expect(store.row.status).toBe("ABORTED");
  });

  it("after expiry, keeps an upload R2 already completed instead of answering expired", async () => {
    r2.listR2MultipartParts.mockRejectedValue(new R2NoSuchUploadError("k"));
    r2.headR2Object.mockResolvedValue({ contentLength: 40 * MiB });
    await expect(
      completeUpload(session({ expiresAt: now }), now),
    ).resolves.toEqual({ kind: "assembled" });
    expect(store.row.status).toBe("ASSEMBLED");
    expect(r2.completeR2MultipartUpload).not.toHaveBeenCalled();
  });

  it("refuses after expiry and on a closed session", async () => {
    r2.listR2MultipartParts.mockResolvedValue(fullParts());
    await expect(
      completeUpload(session({ expiresAt: now }), now),
    ).resolves.toEqual({ kind: "expired" });
    await expect(
      completeUpload(session({ status: "ABORTED" }), now),
    ).resolves.toEqual({ kind: "closed" });
  });
});

describe("reject and cancel", () => {
  it("rejects only an ASSEMBLED session and then deletes its object", async () => {
    store.row.status = "ASSEMBLED";
    await expect(
      rejectUpload(session(), "UNSUPPORTED_VIDEO_CODEC"),
    ).resolves.toBe(true);
    expect(store.row).toMatchObject({
      status: "REJECTED",
      rejectReason: "UNSUPPORTED_VIDEO_CODEC",
    });
    expect(r2.deleteR2Object).toHaveBeenCalledWith({
      key: "recordings/r-1/upload-s-1.mp4",
      signal: expect.any(AbortSignal),
    });

    vi.clearAllMocks();
    await expect(rejectUpload(session(), "NOT_MP4")).resolves.toBe(false);
    expect(r2.deleteR2Object).not.toHaveBeenCalled();
  });

  it("stages the uploader's notice with the reject's CAS, and only when the CAS matched", async () => {
    store.row = { id: "s-1", status: "ASSEMBLED", uploadedById: "host-1" };
    const stage = vi.fn(async (_tx: unknown) => {});
    await expect(rejectUpload(session(), "NOT_MP4", stage)).resolves.toBe(true);
    expect(stage).toHaveBeenCalledTimes(1);
    await expect(rejectUpload(session(), "NOT_MP4", stage)).resolves.toBe(
      false,
    );
    expect(stage).toHaveBeenCalledTimes(1);
  });

  it("cancel aborts a live session once, releases R2, and a repeat retries the release", async () => {
    await expect(cancelUpload(session())).resolves.toBe("aborted");
    expect(r2.abortR2MultipartUpload).toHaveBeenCalledTimes(1);
    expect(updateMany).toHaveBeenCalledTimes(1);

    r2.deleteR2Object.mockResolvedValueOnce({ success: false });
    await expect(cancelUpload(session())).resolves.toBe("unreleased");
    await expect(cancelUpload(session())).resolves.toBe("aborted");
    expect(r2.abortR2MultipartUpload).toHaveBeenCalledTimes(3);
    expect(store.row.status).toBe("ABORTED");
  });

  it("cancels a product upload by its asset, whoever uploaded it; a recording stays its uploader's", async () => {
    process.env.R2_DIGITAL_PRODUCTS_BUCKET = "digital-products";
    // The uploader's account was deleted after the session was read, nulling the row's uploader.
    store.row = {
      id: "s-1",
      status: "ASSEMBLED",
      uploadedById: null,
      productAssetId: "as-1",
    };
    const product = session({
      purpose: "PRODUCT_ASSET",
      storageKey: "products/dp-1/as-1/as-1.mp4",
      occurrenceId: null,
      recordingId: null,
      productAssetId: "as-1",
    });
    await expect(cancelUpload(product)).resolves.toBe("aborted");
    expect(store.row.status).toBe("ABORTED");
    expect(r2.deleteR2Object).toHaveBeenCalledWith(
      expect.objectContaining({
        key: "products/dp-1/as-1/as-1.mp4",
        bucket: "digital-products",
      }),
    );

    vi.clearAllMocks();
    store.row = { id: "s-1", status: "OPEN", uploadedById: null };
    await expect(cancelUpload(session())).resolves.toBe("closed");
    expect(store.row.status).toBe("OPEN");
    expect(r2.abortR2MultipartUpload).not.toHaveBeenCalled();
  });

  it("cancel cannot undo a finished upload", async () => {
    store.row.status = "DONE";
    await expect(cancelUpload(session())).resolves.toBe("closed");
    expect(r2.abortR2MultipartUpload).not.toHaveBeenCalled();
  });
});
