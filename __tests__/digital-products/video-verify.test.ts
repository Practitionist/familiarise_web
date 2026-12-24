/**
 * @vitest-environment node
 */

/**
 * A video file is verified by the MP4 probe over ETag-fenced ranged reads:
 * H.264 with AAC passes and stores its length, HEVC is rejected with a reason
 * that names the codec and the fix, the multipart session follows the
 * asset's verdict, and a replaced video keeps the lineage rules of any file.
 * A multipart file (above the threshold, by its stored size) is published only
 * when it wins its session's claim, so an upload cancelled, aborted or deleted
 * after the probe rolls the whole promotion back.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("../../lib/auth-helpers", () => ({
  requireApiAuth: async () => ({
    session: { user: { id: "u_1", expertProfileId: "cp_1" } },
  }),
}));
vi.mock("../../lib/rate-limit", () => ({
  applyRateLimit: async () => null,
  digitalProductUploadLimiter: {},
}));
import {
  ascii,
  audio,
  concat,
  ftyp,
  mdat,
  moov,
  u32,
  video,
} from "../fixtures/mp4";

const objects = vi.hoisted(() => new Map<string, Uint8Array>());
/** Objects R2 holds at a declared length beyond their stored bytes. */
const mockLengths = vi.hoisted(() => new Map<string, number>());
// Every r2-client call verification can make, so no run reaches R2.
const mockR2 = vi.hoisted(() => ({
  headR2Object: vi.fn(async ({ key }: { key: string }) => {
    const bytes = objects.get(key);
    return bytes
      ? {
          contentLength: mockLengths.get(key) ?? bytes.length,
          etag: `"${key}"`,
        }
      : null;
  }),
  getR2ObjectRange: vi.fn(
    async (o: {
      key: string;
      start: number;
      endInclusive: number;
      ifMatch?: string;
      bucket?: string;
    }) => {
      const bytes = objects.get(o.key);
      if (!bytes) return null;
      // Past the stored bytes, an object of a declared length reads as zeros.
      const out = new Uint8Array(
        Math.min(o.endInclusive + 1, mockLengths.get(o.key) ?? bytes.length) -
          o.start,
      );
      out.set(bytes.slice(o.start, o.endInclusive + 1));
      return out;
    },
  ),
  deleteR2Object: vi.fn(async function () {
    return { success: true };
  }),
}));
vi.mock("../../lib/storage/r2-client", () => {
  class R2PreconditionFailedError extends Error {}
  return {
    R2PreconditionFailedError,
    headR2Object: (o: { key: string }) => mockR2.headR2Object(o),
    getR2ObjectRange: (o: Parameters<typeof mockR2.getR2ObjectRange>[0]) =>
      mockR2.getR2ObjectRange(o),
    deleteR2Object: () => mockR2.deleteR2Object(),
    listR2Keys: vi.fn(async function () {
      return {
        keys: [],
        truncated: false,
        objects: [],
      };
    }),
    abortR2MultipartUpload: vi.fn(async function () {
      return { success: true };
    }),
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
interface Session {
  productAssetId: string;
  status: string;
}
const mockAssets: Asset[] = vi.hoisted(() => []);
const mockSessions: Session[] = vi.hoisted(() => []);
const mockSessionUpdates: unknown[] = vi.hoisted(() => []);
type Where = Record<string, unknown>;
const mockMatch = vi.hoisted(
  () => (row: object, where: Where) =>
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
    }),
);

vi.mock("../../lib/prisma", () => {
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
      updateMany: async (args: { where: Where; data: { status: string } }) => {
        mockSessionUpdates.push(args);
        const hits = mockSessions.filter((s) => mockMatch(s, args.where));
        hits.forEach((h) => Object.assign(h, args.data));
        return { count: hits.length };
      },
    },
    $executeRaw: async () => 1,
  };
  // A thrown transaction rolls back: every row is restored in place.
  const restore = <T extends object>(rows: T[], saved: T[]) =>
    rows.forEach((row, i) => {
      for (const key of Object.keys(row)) Reflect.deleteProperty(row, key);
      Object.assign(row, saved[i]);
    });
  return {
    __esModule: true,
    default: {
      digitalProductAsset,
      digitalProduct: {
        findFirst: async () => ({
          id: "dp_1",
          expertProfileId: "cp_1",
          slug: "course-1",
          status: "DRAFT",
          category: "VIDEO",
          takenDownAt: null,
        }),
      },
      $transaction: async (cb: (t: typeof tx) => Promise<unknown>) => {
        const assets = mockAssets.map((a) => ({ ...a }));
        const sessions = mockSessions.map((s) => ({ ...s }));
        try {
          return await cb(tx);
        } catch (error) {
          restore(mockAssets, assets);
          restore(mockSessions, sessions);
          throw error;
        }
      },
    },
  };
});

import { verifyDigitalProductAsset } from "../../lib/digital-products/verify-asset";
import { describeRejectReason } from "../../lib/digital-products/reject-reasons";
import { POST as commitRoute } from "../../app/api/digital-products/[productId]/assets/[assetId]/commit/route";
import { DIGITAL_PRODUCT_MULTIPART_THRESHOLD_BYTES } from "../../lib/digital-products/constants";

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

/** An H.264 video of `sizeBytes`: its boxes, then an mdat that runs to that length. */
function putSized(
  id: string,
  version: number,
  sizeBytes: number,
  status = "PENDING",
  codec = "avc1",
) {
  const boxes = concat(ftyp(), moov(video(codec), audio()));
  const row = put(
    id,
    version,
    concat(boxes, u32(sizeBytes - boxes.length), ascii("mdat")),
    status,
  );
  row.sizeBytes = sizeBytes;
  mockLengths.set(row.storageKey, sizeBytes);
  return row;
}
/** Above the threshold: the file went up in parts. */
const MULTIPART_BYTES = DIGITAL_PRODUCT_MULTIPART_THRESHOLD_BYTES + 1;

beforeEach(() => {
  vi.clearAllMocks();
  objects.clear();
  mockLengths.clear();
  mockAssets.length = 0;
  mockSessions.length = 0;
  mockSessionUpdates.length = 0;
  process.env.R2_DIGITAL_PRODUCTS_BUCKET = "digital-products";
});

it("verifies an H.264 video, stores its length and settles its session", async () => {
  const row = putSized("as_1", 1, MULTIPART_BYTES);
  mockSessions.push({ productAssetId: "as_1", status: "ASSEMBLED" });
  expect(await verifyDigitalProductAsset(row)).toEqual({ status: "VERIFIED" });
  expect(mockSessions[0].status).toBe("DONE");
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

it("rejects an HEVC multipart upload by its session's claim: the session goes REJECTED with the file", async () => {
  const row = putSized("as_1", 1, MULTIPART_BYTES, "PENDING", "hvc1");
  mockSessions.push({ productAssetId: "as_1", status: "ASSEMBLED" });
  expect(await verifyDigitalProductAsset(row)).toEqual({
    status: "REJECTED",
    reason: "VIDEO_UNSUPPORTED_VIDEO_CODEC:hvc1",
  });
  expect(mockSessions[0].status).toBe("REJECTED");
  expect(mockR2.deleteR2Object).toHaveBeenCalledTimes(1);
});

it("rejects nothing once the sweep took an HEVC multipart upload's session: the file stays for the sweep", async () => {
  const row = putSized("as_1", 1, MULTIPART_BYTES, "PENDING", "hvc1");
  mockSessions.push({ productAssetId: "as_1", status: "ABORTED" });
  expect(await verifyDigitalProductAsset(row)).toEqual({ status: "CLOSED" });
  expect(row.status).toBe("PENDING");
  expect(mockR2.deleteR2Object).not.toHaveBeenCalled();
});

it("refuses a video over 2 GiB on commit, whatever the browser declared", async () => {
  const row = put("as_1", 1, h264);
  const bigger = 2 * 1024 * 1024 * 1024 + 1;
  mockR2.headR2Object.mockResolvedValueOnce({
    contentLength: bigger,
    etag: '"x"',
  });
  row.sizeBytes = bigger;
  // Above the multipart threshold the file went up in parts, so it has a live session to reject with it.
  mockSessions.push({ productAssetId: "as_1", status: "ASSEMBLED" });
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

describe("the session claim", () => {
  it("publishes nothing when the upload is aborted after the probe, and the commit answers UPLOAD_CLOSED", async () => {
    const v1 = put("as_1", 1, h264, "VERIFIED");
    const v2 = putSized("as_2", 2, MULTIPART_BYTES);
    mockSessions.push({ productAssetId: "as_2", status: "ASSEMBLED" });
    // An erasure or a cancel aborts the session while the probe reads R2.
    mockR2.getR2ObjectRange.mockImplementationOnce(async (o) => {
      mockSessions[0].status = "ABORTED";
      return objects.get(o.key)?.slice(o.start, o.endInclusive + 1) ?? null;
    });
    expect(await verifyDigitalProductAsset(v2)).toEqual({ status: "CLOSED" });
    expect(v1.status).toBe("VERIFIED");
    expect(v1).not.toHaveProperty("supersededAt");
    expect(v2.status).toBe("PENDING");
    expect(v2).not.toHaveProperty("verifiedAt");
    expect(mockSessions[0].status).toBe("ABORTED");
    expect(mockR2.deleteR2Object).not.toHaveBeenCalled();

    const res = await commitRoute(new Request("http://localhost/x"), {
      params: Promise.resolve({ productId: "dp_1", assetId: "as_2" }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "UPLOAD_CLOSED" });
    expect([v1.status, v2.status]).toEqual(["VERIFIED", "PENDING"]);
  });

  it("publishes nothing when the session row is deleted after the probe, and the commit answers UPLOAD_CLOSED", async () => {
    const v1 = put("as_1", 1, h264, "VERIFIED");
    const v2 = putSized("as_2", 2, MULTIPART_BYTES);
    mockSessions.push({ productAssetId: "as_2", status: "ASSEMBLED" });
    // An erasure aborts, releases and deletes the session row while the probe reads R2.
    mockR2.getR2ObjectRange.mockImplementationOnce(async (o) => {
      mockSessions.length = 0;
      return objects.get(o.key)?.slice(o.start, o.endInclusive + 1) ?? null;
    });
    expect(await verifyDigitalProductAsset(v2)).toEqual({ status: "CLOSED" });
    expect(v1.status).toBe("VERIFIED");
    expect(v1).not.toHaveProperty("supersededAt");
    expect(v2.status).toBe("PENDING");
    expect(v2).not.toHaveProperty("verifiedAt");
    expect(mockR2.deleteR2Object).not.toHaveBeenCalled();

    const res = await commitRoute(new Request("http://localhost/x"), {
      params: Promise.resolve({ productId: "dp_1", assetId: "as_2" }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "UPLOAD_CLOSED" });
    expect([v1.status, v2.status]).toEqual(["VERIFIED", "PENDING"]);
  });

  it("verifies a single-PUT file at the threshold with no session, and a multipart file with a live session", async () => {
    const single = putSized(
      "as_1",
      1,
      DIGITAL_PRODUCT_MULTIPART_THRESHOLD_BYTES,
    );
    expect(await verifyDigitalProductAsset(single)).toEqual({
      status: "VERIFIED",
    });

    const multipart = putSized("as_2", 2, MULTIPART_BYTES);
    mockSessions.push({ productAssetId: "as_2", status: "ASSEMBLED" });
    expect(await verifyDigitalProductAsset(multipart)).toEqual({
      status: "VERIFIED",
    });
    expect([single.status, multipart.status]).toEqual([
      "SUPERSEDED",
      "VERIFIED",
    ]);
    expect(mockSessions[0].status).toBe("DONE");
  });
});
