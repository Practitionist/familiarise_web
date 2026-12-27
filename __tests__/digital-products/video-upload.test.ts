/**
 * @vitest-environment node
 */

/**
 * A video product's files: MP4 only and nothing else in it, 2 GiB a file and
 * 10 GiB and 20 files a product under the product row lock, and a file over
 * 100 MB reserved together with its PRODUCT_ASSET multipart session in the
 * digital products bucket, then driven through the product's session routes
 * (status for resume, parts, complete, cancel). A recording session can never
 * be reached through a product route, nor a product session through a
 * recording route.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
vi.mock("../../lib/auth-helpers", () => ({
  requireApiAuth: async () => ({
    session: { user: { id: "u_1", expertProfileId: "cp_1" } },
  }),
}));
vi.mock("../../lib/auth-server", () => ({
  getSession: async () => ({
    user: { id: "u_1", expertProfileId: "cp_1" },
  }),
}));
vi.mock("../../lib/rate-limit", () => ({
  applyRateLimit: async () => null,
  digitalProductUploadLimiter: {},
  streamApiLimiter: {},
}));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

// Every r2-client call the code under test can make, so no run reaches R2.
const mockR2 = vi.hoisted(() => ({
  createR2MultipartUpload: vi.fn(async (_o: { bucket?: string }) => "up_1"),
  abortR2MultipartUpload: vi.fn(async function (_o: { bucket?: string }) {
    return {
      success: true,
    };
  }),
  createR2PresignedPutUrl: vi.fn((_o: object) => "https://r2/put"),
  createR2PresignedUploadPartUrl: vi.fn(
    (o: { partNumber: number; contentLength: number; bucket?: string }) =>
      `https://r2/part/${o.partNumber}?len=${o.contentLength}&b=${o.bucket}`,
  ),
  listR2MultipartParts: vi.fn(
    async (
      _o: object,
    ): Promise<{ partNumber: number; size: number; etag: string }[]> => [],
  ),
  completeR2MultipartUpload: vi.fn(async (_o: object) => undefined),
  headR2Object: vi.fn(
    async (
      _o: object,
    ): Promise<{ contentLength: number; etag: string } | null> => null,
  ),
  deleteR2Object: vi.fn(async function (_o: object) {
    return { success: true };
  }),
}));
vi.mock("../../lib/storage/r2-client", () => {
  class R2NoSuchUploadError extends Error {}
  const call =
    (name: keyof typeof mockR2) =>
    (...a: unknown[]) =>
      (mockR2[name] as (...x: unknown[]) => unknown)(...a);
  return {
    R2NoSuchUploadError,
    R2_CREATE_ONLY_HEADER: { "If-None-Match": "*" },
    createR2MultipartUpload: call("createR2MultipartUpload"),
    abortR2MultipartUpload: call("abortR2MultipartUpload"),
    createR2PresignedPutUrl: call("createR2PresignedPutUrl"),
    createR2PresignedUploadPartUrl: call("createR2PresignedUploadPartUrl"),
    listR2MultipartParts: call("listR2MultipartParts"),
    completeR2MultipartUpload: call("completeR2MultipartUpload"),
    headR2Object: call("headR2Object"),
    deleteR2Object: call("deleteR2Object"),
  };
});

type Where = Record<string, unknown>;
interface Asset {
  id: string;
  productId: string;
  lineageId: string;
  storageKey: string;
  mimeType: string;
  sizeBytes: number;
  order: number;
  version: number;
  status: string;
}
interface Upload {
  id: string;
  purpose: string;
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
  contentFingerprint: string | null;
  expiresAt: Date;
  createdAt: Date;
}
const mockAssets: Asset[] = vi.hoisted(() => []);
const mockUploads: Upload[] = vi.hoisted(() => []);
const mockProduct = vi.hoisted(() => ({
  id: "dp_1",
  expertProfileId: "cp_1",
  organizationId: null,
  organization: null,
  slug: "course-1",
  status: "DRAFT",
  category: "VIDEO",
  takenDownAt: null,
}));

function mockMatch<T extends object>(row: T, where: Where): boolean {
  return Object.entries(where).every(([key, cond]) => {
    const value = (row as Record<string, unknown>)[key];
    if (cond && typeof cond === "object" && "in" in cond) {
      return (cond as { in: unknown[] }).in.includes(value);
    }
    if (cond && typeof cond === "object" && "not" in cond) {
      return value !== (cond as { not: unknown }).not;
    }
    return value === cond;
  });
}

/** The relation filter on a product session: its asset, that asset's product and owner. */
function mockUploadMatch(row: Upload, where: Where): boolean {
  const { productAsset, ...plain } = where as Where & {
    productAsset?: {
      id: string;
      productId: string;
      product: { expertProfileId: string };
    };
  };
  if (!mockMatch(row, plain)) return false;
  if (!productAsset) return true;
  const asset = mockAssets.find((a) => a.id === row.productAssetId);
  return (
    asset !== undefined &&
    asset.id === productAsset.id &&
    asset.productId === productAsset.productId &&
    mockProduct.id === asset.productId &&
    mockProduct.expertProfileId === productAsset.product.expertProfileId
  );
}

vi.mock("../../lib/prisma", () => {
  const digitalProductAsset = {
    findMany: async ({ where }: { where: Where }) =>
      mockAssets.filter((a) => mockMatch(a, where)),
    findFirst: async ({
      where,
      orderBy,
    }: {
      where: Where;
      orderBy?: object;
    }) => {
      const hits = mockAssets.filter((a) => mockMatch(a, where));
      if (orderBy) hits.sort((a, b) => b.order - a.order);
      return hits[0] ?? null;
    },
    findUnique: async ({ where }: { where: { id: string } }) =>
      mockAssets.find((a) => a.id === where.id) ?? null,
    aggregate: async ({ where }: { where: Where }) => ({
      _max: {
        version:
          Math.max(
            0,
            ...mockAssets
              .filter((a) => mockMatch(a, where))
              .map((a) => a.version),
          ) || null,
      },
    }),
    create: async ({ data }: { data: Asset }) => {
      mockAssets.push({ ...data });
      return data;
    },
    updateMany: async ({ where, data }: { where: Where; data: object }) => {
      const hits = mockAssets.filter((a) => mockMatch(a, where));
      hits.forEach((h) => Object.assign(h, data));
      return { count: hits.length };
    },
    deleteMany: async ({ where }: { where: Where }) => {
      const keep = mockAssets.filter((a) => !mockMatch(a, where));
      const count = mockAssets.length - keep.length;
      mockAssets.splice(0, mockAssets.length, ...keep);
      // A session row goes with its asset (onDelete: Cascade).
      const sessions = mockUploads.filter(
        (u) =>
          u.productAssetId === null ||
          keep.some((a) => a.id === u.productAssetId),
      );
      mockUploads.splice(0, mockUploads.length, ...sessions);
      return { count };
    },
  };
  const multipartUpload = {
    create: async ({
      data,
    }: {
      data: Omit<
        Upload,
        | "id"
        | "createdAt"
        | "occurrenceId"
        | "recordingId"
        | "rejectReason"
        | "contentFingerprint"
      > & { contentFingerprint?: string };
    }) => {
      const row: Upload = {
        id: `mu_${mockUploads.length + 1}`,
        occurrenceId: null,
        recordingId: null,
        rejectReason: null,
        contentFingerprint: null,
        createdAt: new Date(),
        ...data,
      };
      mockUploads.push(row);
      return row;
    },
    findFirst: async ({ where }: { where: Where }) =>
      mockUploads.find((u) => mockUploadMatch(u, where)) ?? null,
    findUnique: async ({ where }: { where: { id: string } }) =>
      mockUploads.find((u) => u.id === where.id) ?? null,
    updateMany: async ({ where, data }: { where: Where; data: object }) => {
      const hits = mockUploads.filter((u) => mockMatch(u, where));
      hits.forEach((h) => Object.assign(h, data));
      return { count: hits.length };
    },
  };
  const digitalProduct = {
    findFirst: async ({ where }: { where: { expertProfileId: string } }) =>
      where.expertProfileId === mockProduct.expertProfileId
        ? mockProduct
        : null,
    findUnique: async () => mockProduct,
  };
  let queue: Promise<unknown> = Promise.resolve();
  const tx = {
    digitalProductAsset,
    digitalProduct,
    multipartUpload,
    $executeRaw: async () => 1,
  };
  return {
    __esModule: true,
    default: {
      digitalProductAsset,
      digitalProduct,
      multipartUpload,
      // One product row lock: transactions run one after another.
      $transaction: (cb: (t: typeof tx) => Promise<unknown>) => {
        const run = queue.then(() => cb(tx));
        queue = run.catch(() => undefined);
        return run;
      },
    },
  };
});

import { NextRequest } from "next/server";
import { R2NoSuchUploadError } from "../../lib/storage/r2-client";
import {
  reservePendingAsset,
  uploadRefusalResponse,
} from "../../lib/digital-products/creator";
import {
  assetUploadResponseSchema,
  assetUploadRequestSchema,
} from "../../schemas/digital-products";
import {
  presignPartsBodySchema,
  uploadSessionSchema,
} from "../../lib/storage/multipart-contract";
import { POST as uploadUrl } from "../../app/api/digital-products/[productId]/assets/upload-url/route";
import {
  DELETE as cancelRoute,
  GET as statusRoute,
} from "../../app/api/digital-products/[productId]/assets/[assetId]/upload/route";
import { POST as partsRoute } from "../../app/api/digital-products/[productId]/assets/[assetId]/upload/parts/route";
import { POST as completeRoute } from "../../app/api/digital-products/[productId]/assets/[assetId]/upload/complete/route";
import { GET as recordingStatusRoute } from "../../app/api/stream/recordings/uploads/[uploadId]/route";

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;
const FP = "a".repeat(64);
const OTHER_FP = "b".repeat(64);
const product = {
  ...mockProduct,
  category: "VIDEO" as const,
  status: "DRAFT" as const,
};
const video = (sizeBytes: number, fileName = "lesson.mp4") => ({
  product,
  uploadedById: "u_1",
  fileName,
  mimeType: "video/mp4" as const,
  sizeBytes,
  contentFingerprint: FP,
});
const assetParams = (assetId: string, productId = "dp_1") => ({
  params: Promise.resolve({ productId, assetId }),
});
const req = (body?: unknown) =>
  new NextRequest("http://localhost/x", {
    method: "POST",
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const seedLive = (n: number, sizeBytes: number) => {
  for (let i = 0; i < n; i++) {
    mockAssets.push({
      id: `as_${i}`,
      productId: "dp_1",
      lineageId: `lin_${i}`,
      storageKey: `products/dp_1/lin_${i}/as_${i}.mp4`,
      mimeType: "video/mp4",
      sizeBytes,
      order: i,
      version: 1,
      status: "VERIFIED",
    });
  }
};

beforeEach(() => {
  vi.clearAllMocks();
  mockAssets.length = 0;
  mockUploads.length = 0;
  mockProduct.category = "VIDEO";
  process.env.R2_DIGITAL_PRODUCTS_BUCKET = "digital-products";
});

describe("category and caps", () => {
  it("lets a video product take MP4 only, and a document product refuse MP4", async () => {
    const pdf = await reservePendingAsset({
      ...video(10, "notes.pdf"),
      mimeType: "application/pdf",
    });
    expect(pdf).toEqual({
      ok: false,
      refusal: "CATEGORY_MISMATCH",
      category: "VIDEO",
    });
    mockProduct.category = "DOCUMENT";
    const mp4 = await reservePendingAsset({
      ...video(10),
      product: { ...product, category: "DOCUMENT" },
    });
    expect(mp4).toEqual({
      ok: false,
      refusal: "CATEGORY_MISMATCH",
      category: "DOCUMENT",
    });
    expect(mockAssets).toHaveLength(0);
    // The refused multipart reservations returned their R2 uploads.
    expect(mockR2.abortR2MultipartUpload).toHaveBeenCalledTimes(0);
  });

  it("takes a 2 GiB video, refuses one byte more, and keeps 250 MB for other categories", async () => {
    // A valid multipart request but for its size, so only the 2 GiB cap can refuse it.
    const over = assetUploadRequestSchema.safeParse({
      fileName: "a.mp4",
      mimeType: "video/mp4",
      sizeBytes: 2 * GiB + 1,
      contentFingerprint: FP,
    });
    expect(over.success).toBe(false);
    expect(over.error?.issues.map((i) => i.path.join("."))).toEqual([
      "sizeBytes",
    ]);
    const ok = await reservePendingAsset(video(2 * GiB));
    expect(ok.ok && ok.upload.kind).toBe("multipart");

    mockAssets.length = 0;
    mockProduct.category = "DOCUMENT";
    const big = await reservePendingAsset({
      ...video(251 * MiB, "big.pdf"),
      mimeType: "application/pdf",
    });
    expect(big).toEqual({
      ok: false,
      refusal: "FILE_TOO_LARGE",
      category: "DOCUMENT",
    });
    expect(!big.ok && (await uploadRefusalResponse(big).json())).toMatchObject({
      code: "FILE_TOO_LARGE",
      error: "A file in this product can be at most 250 MB",
    });
    // The losing reservation's R2 upload was created, then aborted.
    expect(mockR2.abortR2MultipartUpload).toHaveBeenCalledTimes(1);
  });

  it("lets the product lock decide the last 10 GiB and the twentieth file", async () => {
    seedLive(5, 2 * GiB - MiB);
    const bytes = await Promise.all([
      reservePendingAsset(video(10 * MiB + MiB * 4)),
      reservePendingAsset(video(10 * MiB + MiB * 4)),
    ]);
    // 5 × (2 GiB − 1 MiB) leaves 5 MiB: neither 14 MiB file fits.
    expect(bytes.map((r) => (r.ok ? "ok" : r.refusal))).toEqual([
      "PRODUCT_TOO_LARGE",
      "PRODUCT_TOO_LARGE",
    ]);

    mockAssets.length = 0;
    seedLive(4, 2 * GiB);
    const last = await Promise.all([
      reservePendingAsset(video(2 * GiB - 1)),
      reservePendingAsset(video(2 * GiB - 1)),
    ]);
    expect(last.map((r) => (r.ok ? "ok" : r.refusal)).sort()).toEqual([
      "PRODUCT_TOO_LARGE",
      "ok",
    ]);
    const refused = last.find((r) => !r.ok);
    expect(
      refused && !refused.ok && (await uploadRefusalResponse(refused).json()),
    ).toMatchObject({
      error: "A product holds at most 10 GB of files",
      limit: 10 * GiB,
    });

    mockAssets.length = 0;
    seedLive(19, MiB);
    const slots = await Promise.all([
      reservePendingAsset(video(MiB)),
      reservePendingAsset(video(MiB)),
    ]);
    expect(slots.map((r) => (r.ok ? "ok" : r.refusal)).sort()).toEqual([
      "TOO_MANY_FILES",
      "ok",
    ]);
  });
});

describe("multipart reservation and the product session routes", () => {
  it("keeps a 100 MB file on the single create-only PUT", async () => {
    const small = await reservePendingAsset(video(100 * MiB));
    expect(small.ok && small.upload.kind).toBe("single");
    expect(mockR2.createR2MultipartUpload).not.toHaveBeenCalled();
    expect(mockUploads).toHaveLength(0);
  });

  it("reserves the asset and its PRODUCT_ASSET session together, then serves status, parts, complete and cancel", async () => {
    const size = 40 * MiB;
    const res = await uploadUrl(
      new Request("http://localhost/x", {
        method: "POST",
        body: JSON.stringify({
          fileName: "lesson.mp4",
          mimeType: "video/mp4",
          sizeBytes: size,
        }),
      }),
      { params: Promise.resolve({ productId: "dp_1" }) },
    );
    // Over the 100 MB line only, so this 40 MiB one is single; reserve a big one.
    expect(assetUploadResponseSchema.parse(await res.json()).data.kind).toBe(
      "single",
    );

    const big = await uploadUrl(
      new Request("http://localhost/x", {
        method: "POST",
        body: JSON.stringify({
          fileName: "lesson-2.mp4",
          mimeType: "video/mp4",
          sizeBytes: 101 * MiB,
          contentFingerprint: FP,
        }),
      }),
      { params: Promise.resolve({ productId: "dp_1" }) },
    );
    expect(big.status).toBe(201);
    const reserved = assetUploadResponseSchema.parse(await big.json()).data;
    if (reserved.kind !== "multipart") throw new Error("expected multipart");
    const asset = mockAssets.find((a) => a.id === reserved.assetId);
    const upload = mockUploads[0];
    expect(asset?.status).toBe("PENDING");
    expect(upload).toMatchObject({
      purpose: "PRODUCT_ASSET",
      status: "OPEN",
      productAssetId: reserved.assetId,
      storageKey: asset?.storageKey,
      r2UploadId: "up_1",
      sizeBytes: 101 * MiB,
      partSizeBytes: 16 * MiB,
      uploadedById: "u_1",
      contentFingerprint: FP,
    });
    expect(asset?.storageKey).toBe(
      `products/dp_1/${reserved.assetId}/${reserved.assetId}.mp4`,
    );
    expect(mockR2.createR2MultipartUpload).toHaveBeenCalledWith(
      expect.objectContaining({
        key: asset?.storageKey,
        contentType: "video/mp4",
        bucket: "digital-products",
      }),
    );
    expect(reserved.session).toMatchObject({
      partCount: 7,
      status: "OPEN",
      contentFingerprint: FP,
    });

    // Resume: R2 holds parts 1 and 2 at their size.
    mockR2.listR2MultipartParts.mockResolvedValue([
      { partNumber: 1, size: 16 * MiB, etag: '"e1"' },
      { partNumber: 2, size: 16 * MiB, etag: '"e2"' },
    ]);
    const status = await statusRoute(req(), assetParams(reserved.assetId));
    expect(
      uploadSessionSchema.parse(await status.json()).uploadedPartNumbers,
    ).toEqual([1, 2]);
    expect(mockR2.listR2MultipartParts).toHaveBeenCalledWith(
      expect.objectContaining({ bucket: "digital-products" }),
    );

    const partsBody = { partNumbers: [3, 7], contentFingerprint: FP };
    expect(presignPartsBodySchema.safeParse(partsBody).success).toBe(true);
    const parts = await partsRoute(
      req(partsBody),
      assetParams(reserved.assetId),
    );
    expect(await parts.json()).toEqual({
      parts: [
        {
          partNumber: 3,
          url: `https://r2/part/3?len=${16 * MiB}&b=digital-products`,
        },
        {
          partNumber: 7,
          url: `https://r2/part/7?len=${101 * MiB - 6 * 16 * MiB}&b=digital-products`,
        },
      ],
    });

    const incomplete = await completeRoute(
      req(),
      assetParams(reserved.assetId),
    );
    expect(incomplete.status).toBe(409);
    expect(await incomplete.json()).toMatchObject({
      code: "UPLOAD_INCOMPLETE",
      missingPartNumbers: [3, 4, 5, 6, 7],
    });
    mockR2.listR2MultipartParts.mockResolvedValue(
      Array.from({ length: 7 }, (_, i) => ({
        partNumber: i + 1,
        size: i < 6 ? 16 * MiB : 101 * MiB - 6 * 16 * MiB,
        etag: `"e${i + 1}"`,
      })),
    );
    const done = await completeRoute(req(), assetParams(reserved.assetId));
    expect(await done.json()).toEqual({ status: "ASSEMBLED" });
    expect(mockR2.completeR2MultipartUpload).toHaveBeenCalledWith(
      expect.objectContaining({ bucket: "digital-products", uploadId: "up_1" }),
    );
    expect(upload.status).toBe("ASSEMBLED");

    // Cancel retires the PENDING file first, then aborts the upload and deletes the row.
    const cancelled = await cancelRoute(req(), assetParams(reserved.assetId));
    expect(await cancelled.json()).toEqual({ status: "ABORTED" });
    expect(upload.status).toBe("ABORTED");
    // The release runs in the product bucket, each call under the per-call cap.
    expect(mockR2.abortR2MultipartUpload).toHaveBeenCalledWith(
      expect.objectContaining({
        uploadId: "up_1",
        bucket: "digital-products",
        signal: expect.any(AbortSignal),
      }),
    );
    expect(mockR2.deleteR2Object).toHaveBeenCalledWith(
      expect.objectContaining({
        key: asset?.storageKey,
        bucket: "digital-products",
        signal: expect.any(AbortSignal),
      }),
    );
    expect(mockAssets.find((a) => a.id === reserved.assetId)).toBeUndefined();
  });

  it("refuses a multipart reservation whose fingerprint is missing or malformed, before any R2 call", async () => {
    const body = (contentFingerprint?: string) =>
      new Request("http://localhost/x", {
        method: "POST",
        body: JSON.stringify({
          fileName: "lesson.mp4",
          mimeType: "video/mp4",
          sizeBytes: 101 * MiB,
          ...(contentFingerprint === undefined ? {} : { contentFingerprint }),
        }),
      });
    const productParams = { params: Promise.resolve({ productId: "dp_1" }) };
    for (const bad of [
      undefined,
      "A".repeat(64),
      "a".repeat(63),
      "g".repeat(64),
    ]) {
      const res = await uploadUrl(body(bad), productParams);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: "INVALID_INPUT" });
    }
    expect(mockR2.createR2MultipartUpload).not.toHaveBeenCalled();
    expect(mockAssets).toHaveLength(0);
    expect(mockUploads).toHaveLength(0);
    // A single-PUT file needs none.
    expect(
      assetUploadRequestSchema.safeParse({
        fileName: "notes.mp4",
        mimeType: "video/mp4",
        sizeBytes: 100 * MiB,
      }).success,
    ).toBe(true);
  });

  it("signs no part for another file's fingerprint, nor for a session that holds none", async () => {
    const reserved = await reservePendingAsset(video(200 * MiB));
    if (!reserved.ok || reserved.upload.kind !== "multipart") {
      throw new Error("expected multipart");
    }
    const { assetId } = reserved.upload;
    const mismatch = await partsRoute(
      req({ partNumbers: [1], contentFingerprint: OTHER_FP }),
      assetParams(assetId),
    );
    expect(mismatch.status).toBe(409);
    expect(await mismatch.json()).toMatchObject({
      code: "UPLOAD_FILE_MISMATCH",
    });

    mockUploads[0].contentFingerprint = null;
    const none = await partsRoute(
      req({ partNumbers: [1], contentFingerprint: FP }),
      assetParams(assetId),
    );
    expect(none.status).toBe(409);
    expect(mockR2.createR2PresignedUploadPartUrl).not.toHaveBeenCalled();
  });

  it("settles a product upload R2 completed but never recorded, and answers not found once its row is gone", async () => {
    const reserved = await reservePendingAsset(video(200 * MiB));
    if (!reserved.ok || reserved.upload.kind !== "multipart") {
      throw new Error("expected multipart");
    }
    const { assetId } = reserved.upload;
    const upload = mockUploads[0];
    mockR2.listR2MultipartParts
      .mockRejectedValueOnce(new R2NoSuchUploadError(upload.storageKey))
      .mockRejectedValueOnce(new R2NoSuchUploadError(upload.storageKey));
    mockR2.headR2Object.mockResolvedValueOnce({
      contentLength: 200 * MiB,
      etag: '"e"',
    });

    const status = await statusRoute(req(), assetParams(assetId));
    expect(uploadSessionSchema.parse(await status.json()).status).toBe(
      "ASSEMBLED",
    );
    expect(upload.status).toBe("ASSEMBLED");
    expect(mockR2.headR2Object).toHaveBeenCalledWith(
      expect.objectContaining({
        key: upload.storageKey,
        bucket: "digital-products",
      }),
    );
    const parts = await partsRoute(
      req({ partNumbers: [1], contentFingerprint: FP }),
      assetParams(assetId),
    );
    expect(await parts.json()).toMatchObject({ code: "UPLOAD_CLOSED" });
    expect(mockR2.createR2PresignedUploadPartUrl).not.toHaveBeenCalled();

    // The file is removed while the read settles its session.
    upload.status = "OPEN";
    mockR2.headR2Object.mockImplementationOnce(async () => {
      mockUploads.length = 0;
      return null;
    });
    const gone = await statusRoute(req(), assetParams(assetId));
    expect(gone.status).toBe(404);
  });

  it("answers not found for another product's file, a single-PUT file and a recording session", async () => {
    const reserved = await reservePendingAsset(video(200 * MiB));
    if (!reserved.ok || reserved.upload.kind !== "multipart") {
      throw new Error("expected multipart");
    }
    const { assetId } = reserved.upload;
    expect(
      (await statusRoute(req(), assetParams(assetId, "dp_other"))).status,
    ).toBe(404);

    const single = await reservePendingAsset(video(MiB));
    if (!single.ok) throw new Error("expected a reservation");
    expect(
      (await statusRoute(req(), assetParams(single.upload.assetId))).status,
    ).toBe(404);

    // A recording session's id is not an asset id, and the recording route refuses a product session.
    mockUploads.push({
      ...mockUploads[0],
      id: "mu_rec",
      purpose: "SESSION_RECORDING",
      productAssetId: null,
      occurrenceId: "occ_1",
      recordingId: "rec_1",
      storageKey: "recordings/rec_1/upload-mu_rec.mp4",
    });
    expect((await statusRoute(req(), assetParams("mu_rec"))).status).toBe(404);
    const productSessionId = mockUploads[0].id;
    expect(
      (
        await recordingStatusRoute(req(), {
          params: Promise.resolve({ uploadId: productSessionId }),
        })
      ).status,
    ).toBe(404);
    const recording = await recordingStatusRoute(req(), {
      params: Promise.resolve({ uploadId: "mu_rec" }),
    });
    expect(recording.status).toBe(200);
  });
});

describe("cancelling a product upload", () => {
  const reserveMultipart = async () => {
    const reserved = await reservePendingAsset(video(200 * MiB));
    if (!reserved.ok || reserved.upload.kind !== "multipart") {
      throw new Error("expected multipart");
    }
    const upload = mockUploads[0];
    upload.status = "ASSEMBLED";
    return { assetId: reserved.upload.assetId, upload };
  };

  it("keeps the asset and session rows while R2 has not confirmed the release, and a repeated cancel retries it", async () => {
    const { assetId, upload } = await reserveMultipart();
    const failed = { success: false, error: "R2 DeleteObject failed (500)" };
    mockR2.deleteR2Object
      .mockResolvedValueOnce(failed)
      .mockResolvedValueOnce(failed);

    const first = await cancelRoute(req(), assetParams(assetId));
    expect(await first.json()).toEqual({ status: "ABORTED" });
    expect(mockAssets.find((a) => a.id === assetId)).toMatchObject({
      status: "REJECTED",
    });
    expect(upload.status).toBe("ABORTED");

    // The repeat retries the release, and keeps both rows while it still fails.
    await cancelRoute(req(), assetParams(assetId));
    expect(mockR2.abortR2MultipartUpload).toHaveBeenCalledTimes(2);
    expect(mockR2.deleteR2Object).toHaveBeenCalledTimes(2);
    expect(mockAssets.find((a) => a.id === assetId)).toBeDefined();
    expect(mockUploads).toEqual([
      expect.objectContaining({ productAssetId: assetId, status: "ABORTED" }),
    ]);

    const confirmed = await cancelRoute(req(), assetParams(assetId));
    expect(await confirmed.json()).toEqual({ status: "ABORTED" });
    expect(mockR2.deleteR2Object).toHaveBeenCalledTimes(3);
    expect(mockR2.deleteR2Object).toHaveBeenLastCalledWith(
      expect.objectContaining({
        key: upload.storageKey,
        bucket: "digital-products",
      }),
    );
    expect(mockAssets.find((a) => a.id === assetId)).toBeUndefined();
    expect(mockUploads).toHaveLength(0);
  });

  it("lets a manager who is not the uploader cancel: the session is aborted and storage released", async () => {
    const { assetId, upload } = await reserveMultipart();
    upload.uploadedById = "u_colleague";
    const res = await cancelRoute(req(), assetParams(assetId));
    expect(await res.json()).toEqual({ status: "ABORTED" });
    expect(upload.status).toBe("ABORTED");
    expect(mockR2.abortR2MultipartUpload).toHaveBeenCalledWith(
      expect.objectContaining({ uploadId: "up_1", bucket: "digital-products" }),
    );
    expect(mockAssets.find((a) => a.id === assetId)).toBeUndefined();
  });
});

describe("a product file's name", () => {
  const request = (fileName: string) =>
    assetUploadRequestSchema.safeParse({
      fileName,
      mimeType: "application/pdf",
      sizeBytes: 1024,
    }).success;

  it("may not contain NUL, which Postgres cannot store", () => {
    expect(request("guide\u0000.pdf")).toBe(false);
  });

  it("keeps any other Unicode name valid", () => {
    expect(request("मार्गदर्शिका – 😀.pdf")).toBe(true);
  });
});
