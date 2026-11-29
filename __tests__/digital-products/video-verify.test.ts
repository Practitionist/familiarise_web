/**
 * @jest-environment node
 */

/**
 * A video file is verified by the MP4 probe over ETag-fenced ranged reads:
 * H.264 with AAC passes and stores its length, HEVC is rejected with a reason
 * that names the codec and the fix, the multipart session follows the
 * asset's verdict, and a replaced video keeps the lineage rules of any file.
 */
import { audio, concat, ftyp, mdat, moov, video } from "../fixtures/mp4";

const objects = new Map<string, Uint8Array>();
// Every r2-client call verification can make, so no run reaches R2.
const mockR2 = {
  headR2Object: jest.fn(async ({ key }: { key: string }) => {
    const bytes = objects.get(key);
    return bytes ? { contentLength: bytes.length, etag: `"${key}"` } : null;
  }),
  getR2ObjectRange: jest.fn(
    async (o: {
      key: string;
      start: number;
      endInclusive: number;
      ifMatch?: string;
      bucket?: string;
    }) => objects.get(o.key)?.slice(o.start, o.endInclusive + 1) ?? null,
  ),
  deleteR2Object: jest.fn(async () => ({ success: true })),
};
jest.mock("../../lib/storage/r2-client", () => {
  class R2PreconditionFailedError extends Error {}
  return {
    R2PreconditionFailedError,
    headR2Object: (o: { key: string }) => mockR2.headR2Object(o),
    getR2ObjectRange: (o: Parameters<typeof mockR2.getR2ObjectRange>[0]) =>
      mockR2.getR2ObjectRange(o),
    deleteR2Object: () => mockR2.deleteR2Object(),
    listR2Keys: jest.fn(async () => ({
      keys: [],
      truncated: false,
      objects: [],
    })),
    abortR2MultipartUpload: jest.fn(async () => ({ success: true })),
  };
});

interface Asset {
  id: string;
  productId: string;
  lineageId: string;
  version: number;
  storageKey: string;
  mimeType: string;
  sizeBytes: number;
  status: string;
  rejectReason?: string | null;
  durationSeconds?: number | null;
  verifiedAt?: Date;
  purgedAt?: Date | null;
}
const mockAssets: Asset[] = [];
const mockSessionUpdates: unknown[] = [];
type Where = Record<string, unknown>;
const mockMatch = (row: Asset, where: Where) =>
  Object.entries(where).every(([key, cond]) => {
    const value = (row as unknown as Record<string, unknown>)[key];
    if (cond === null) return value === null || value === undefined;
    if (cond && typeof cond === "object") {
      const c = cond as { in?: unknown[]; gt?: number; lt?: number };
      if (c.in) return c.in.includes(value);
      if (c.gt !== undefined) return Number(value) > c.gt;
      if (c.lt !== undefined) return Number(value) < c.lt;
    }
    return value === cond;
  });

jest.mock("../../lib/prisma", () => {
  const digitalProductAsset = {
    findFirst: async ({ where }: { where: Where }) =>
      mockAssets.find((a) => mockMatch(a, where)) ?? null,
    findMany: async ({ where, skip = 0 }: { where: Where; skip?: number }) =>
      mockAssets
        .filter((a) => mockMatch(a, where))
        .sort((a, b) => b.version - a.version)
        .slice(skip),
    count: async ({ where }: { where: Where }) =>
      mockAssets.filter((a) => mockMatch(a, where)).length,
    updateMany: async ({ where, data }: { where: Where; data: object }) => {
      const hits = mockAssets.filter((a) => mockMatch(a, where));
      hits.forEach((h) => Object.assign(h, data));
      return { count: hits.length };
    },
  };
  const tx = {
    digitalProductAsset,
    multipartUpload: {
      updateMany: async (args: unknown) => {
        mockSessionUpdates.push(args);
        return { count: 1 };
      },
    },
    $executeRaw: async () => 1,
  };
  return {
    __esModule: true,
    default: {
      digitalProductAsset,
      $transaction: (cb: (t: typeof tx) => Promise<unknown>) => cb(tx),
    },
  };
});

import { verifyDigitalProductAsset } from "../../lib/digital-products/verify-asset";
import { describeRejectReason } from "../../lib/digital-products/reject-reasons";

const h264 = concat(ftyp(), moov(video(), audio()), mdat(64));
const hevc = concat(ftyp(), moov(video("hvc1"), audio()), mdat(64));

function put(
  id: string,
  version: number,
  bytes: Uint8Array,
  status = "PENDING",
) {
  const row: Asset = {
    id,
    productId: "dp_1",
    lineageId: "lin_1",
    version,
    storageKey: `products/dp_1/lin_1/${id}.mp4`,
    mimeType: "video/mp4",
    sizeBytes: bytes.length,
    status,
  };
  objects.set(row.storageKey, bytes);
  mockAssets.push(row);
  return row;
}

beforeEach(() => {
  jest.clearAllMocks();
  objects.clear();
  mockAssets.length = 0;
  mockSessionUpdates.length = 0;
  process.env.R2_DIGITAL_PRODUCTS_BUCKET = "digital-products";
});

it("verifies an H.264 video, stores its length and settles its session", async () => {
  const row = put("as_1", 1, h264);
  expect(await verifyDigitalProductAsset(row)).toEqual({ status: "VERIFIED" });
  expect(row).toMatchObject({ status: "VERIFIED", durationSeconds: 90 });
  // Every probe read is fenced to the HEAD's ETag, in the products bucket.
  for (const [opts] of mockR2.getR2ObjectRange.mock.calls) {
    expect(opts).toMatchObject({
      ifMatch: `"${row.storageKey}"`,
      bucket: "digital-products",
    });
  }
  expect(mockSessionUpdates).toEqual([
    {
      where: { productAssetId: "as_1", status: { in: ["OPEN", "ASSEMBLED"] } },
      data: { status: "DONE" },
    },
  ]);
});

it("rejects HEVC with a reason that names the codec and the fix, and deletes the object", async () => {
  const row = put("as_1", 1, hevc);
  expect(await verifyDigitalProductAsset(row)).toEqual({
    status: "REJECTED",
    reason: "VIDEO_UNSUPPORTED_VIDEO_CODEC:hvc1",
  });
  expect(row.durationSeconds ?? null).toBeNull();
  expect(describeRejectReason(row.rejectReason ?? null)).toEqual({
    message: "This file is HEVC (H.265). Export it as H.264 MP4.",
    code: "VIDEO_UNSUPPORTED_VIDEO_CODEC",
    detail: "hvc1",
  });
  expect(mockR2.deleteR2Object).toHaveBeenCalledTimes(1);
  expect(mockSessionUpdates).toEqual([
    expect.objectContaining({ data: { status: "REJECTED" } }),
  ]);
});

it("refuses a video over 2 GiB on commit, whatever the browser declared", async () => {
  const row = put("as_1", 1, h264);
  const bigger = 2 * 1024 * 1024 * 1024 + 1;
  mockR2.headR2Object.mockResolvedValueOnce({
    contentLength: bigger,
    etag: '"x"',
  });
  row.sizeBytes = bigger;
  expect(await verifyDigitalProductAsset(row)).toEqual({
    status: "REJECTED",
    reason: "SIZE_MISMATCH",
  });
});

it("keeps lineage rules for a replaced video: the newer supersedes, an older one is refused", async () => {
  const v1 = put("as_1", 1, h264, "VERIFIED");
  const v2 = put("as_2", 2, h264);
  const v3 = put("as_3", 3, h264);
  expect(await verifyDigitalProductAsset(v3)).toEqual({ status: "VERIFIED" });
  expect(v1.status).toBe("SUPERSEDED");
  expect(await verifyDigitalProductAsset(v2)).toEqual({
    status: "REJECTED",
    reason: "NEWER_VERSION_EXISTS",
  });
  expect([v1.status, v2.status, v3.status]).toEqual([
    "SUPERSEDED",
    "REJECTED",
    "VERIFIED",
  ]);
});
