/**
 * @jest-environment node
 */

/**
 * The storage sweep and multipart product uploads: an abandoned upload's R2
 * multipart upload is aborted before its PENDING row is retired, the row is
 * deleted only once both the abort and the object delete are confirmed, and
 * a live session's object is never taken for an orphan. An assembled file
 * waits its own window from assembly for the seller's verify, and an erased
 * creator's in-flight upload is aborted and its session row removed. A file is
 * touched only once its session's claim, past the window and read back from R2, wins.
 */
jest.mock("../../lib/cron/with-cron-lock", () => ({
  withCronLock: (_job: string, _opts: unknown, fn: () => unknown) => fn(),
  readJobCheckpoint: jest.fn(async () => null),
}));
jest.mock("../../lib/observability/report", () => ({
  reportSentryError: jest.fn(),
}));

const events: string[] = [];
// Every r2-client call the sweep can make, so no run reaches R2.
const mockR2 = {
  abort: jest.fn(async (o: { uploadId: string }) => {
    events.push(`abort:${o.uploadId}`);
    return { success: o.uploadId !== "up_fail", error: "R2 500" };
  }),
  remove: jest.fn(async (o: { key: string }) => {
    events.push(`delete:${o.key}`);
    return { success: true };
  }),
  list: jest.fn(),
  listParts: jest.fn(
    async (_o: {
      key: string;
      bucket?: string;
      signal?: AbortSignal;
    }): Promise<
      Array<{ partNumber: number; size: number; etag: string }>
    > => [],
  ),
  head: jest.fn(
    async (_o: {
      key: string;
      bucket?: string;
      signal?: AbortSignal;
    }): Promise<{ contentLength: number } | null> => null,
  ),
};
jest.mock("../../lib/storage/r2-client", () => ({
  R2NoSuchUploadError: class R2NoSuchUploadError extends Error {},
  abortR2MultipartUpload: (o: { uploadId: string }) => mockR2.abort(o),
  deleteR2Object: (o: { key: string }) => mockR2.remove(o),
  listR2Keys: (...a: unknown[]) => mockR2.list(...a),
  listR2MultipartParts: (o: { key: string }) => mockR2.listParts(o),
  headR2Object: (o: { key: string }) => mockR2.head(o),
}));

const HOUR = 60 * 60_000;
const ago = (ms: number) => new Date(Date.now() - ms);
const assetFindMany = jest.fn();
const assetUpdateMany = jest.fn(async (args: { where: object }) => {
  events.push(`retire:${JSON.stringify(args.where)}`);
  return { count: 1 };
});
const assetDeleteMany = jest.fn(async (_a: unknown) => ({ count: 1 }));
const uploadUpdateMany = jest.fn(async (args: { where: object }) => {
  events.push(`session:${JSON.stringify(args.where)}`);
  return { count: 1 };
});
/** The sweep's claim: every asset named is taken unless a test says otherwise. */
const uploadClaim = jest.fn(
  async (args: {
    where: { productAssetId: { in: string[] } };
  }): Promise<{ productAssetId: string }[]> => {
    events.push(`claim:${JSON.stringify(args.where)}`);
    return args.where.productAssetId.in.map((productAssetId) => ({
      productAssetId,
    }));
  },
);
const uploadFindMany = jest.fn(
  async (_a: unknown): Promise<{ storageKey: string }[]> => [],
);
const uploadDeleteMany = jest.fn(async (args: { where: object }) => {
  events.push(`drop-session:${JSON.stringify(args.where)}`);
  return { count: 1 };
});
jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    $queryRaw: async () => [],
    digitalProductAsset: {
      findMany: (...a: unknown[]) => assetFindMany(...a),
      updateMany: (a: { where: object }) => assetUpdateMany(a),
      deleteMany: (a: unknown) => assetDeleteMany(a),
    },
    multipartUpload: {
      findMany: (a: unknown) => uploadFindMany(a),
      updateMany: (a: { where: object }) => uploadUpdateMany(a),
      updateManyAndReturn: (a: {
        where: { productAssetId: { in: string[] } };
      }) => uploadClaim(a),
      deleteMany: (a: { where: object }) => uploadDeleteMany(a),
    },
  },
}));

import { reconcileDigitalProductStorage } from "../../lib/digital-products/storage-sweep";
import { reportSentryError } from "../../lib/observability/report";
import { R2NoSuchUploadError } from "../../lib/storage/r2-client";

beforeEach(() => {
  jest.clearAllMocks();
  events.length = 0;
  process.env.R2_DIGITAL_PRODUCTS_BUCKET = "digital-products";
  mockR2.list.mockResolvedValue({ keys: [], truncated: false, objects: [] });
});

/** A product session past its window, as the selection reads it. */
const upload = (r2UploadId: string, status: string) => ({
  id: `s_${r2UploadId}`,
  purpose: "PRODUCT_ASSET",
  storageKey: `products/p/${r2UploadId}/v.mp4`,
  r2UploadId,
  status,
  sizeBytes: 3 * 16 * 1024 * 1024,
  partSizeBytes: 16 * 1024 * 1024,
  expiresAt: ago(HOUR),
  updatedAt: ago(96 * HOUR),
});

it("aborts an abandoned multipart upload, then retires the row, deletes the object and then the row", async () => {
  assetFindMany
    .mockResolvedValueOnce([
      {
        id: "a_open",
        storageKey: "products/p/up_1/v.mp4",
        status: "PENDING",
        multipartUpload: upload("up_1", "OPEN"),
      },
      {
        id: "a_fail",
        storageKey: "products/p/up_fail/v.mp4",
        status: "PENDING",
        multipartUpload: upload("up_fail", "OPEN"),
      },
      {
        id: "a_single",
        storageKey: "products/p/s/v.pdf",
        status: "PENDING",
        multipartUpload: null,
      },
      {
        id: "a_done",
        storageKey: "products/p/up_done/v.mp4",
        status: "REJECTED",
        multipartUpload: upload("up_done", "REJECTED"),
      },
    ])
    .mockResolvedValueOnce([
      { id: "a_open", storageKey: "products/p/up_1/v.mp4" },
      { id: "a_fail", storageKey: "products/p/up_fail/v.mp4" },
      { id: "a_single", storageKey: "products/p/s/v.pdf" },
      { id: "a_done", storageKey: "products/p/up_done/v.mp4" },
    ]);

  const result = await reconcileDigitalProductStorage({ limit: 25 });

  // Sessions claimed, then R2 aborts, then the PENDING retire, then object deletes.
  expect(events[0]).toMatch(/^claim:.*"in":\["a_open","a_fail"\]/);
  expect(events.slice(1, 3).sort()).toEqual(["abort:up_1", "abort:up_fail"]);
  expect(events[3]).toMatch(/^retire:.*"in":\["a_open","a_fail","a_single"\]/);
  expect(events.slice(4).every((e) => e.startsWith("delete:"))).toBe(true);
  // A completed (REJECTED) session has no upload left to abort.
  expect(mockR2.abort).toHaveBeenCalledTimes(2);
  // The failed abort keeps its row, so its upload id is not lost.
  expect(assetDeleteMany).toHaveBeenCalledWith({
    where: { id: { in: ["a_open", "a_single", "a_done"] }, status: "REJECTED" },
  });
  expect(result.failed).toBe(1);
});

it("treats a live session's object as referenced, not as an orphan", async () => {
  assetFindMany.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
  // The orphan page's lookup of keys that rows name.
  assetFindMany.mockResolvedValueOnce([]);
  uploadFindMany.mockResolvedValueOnce([
    { storageKey: "products/p/live/v.mp4" },
  ]);
  mockR2.list.mockResolvedValueOnce({
    keys: ["products/p/live/v.mp4", "products/p/orphan/v.mp4"],
    truncated: false,
    objects: [
      { key: "products/p/live/v.mp4", lastModified: ago(48 * HOUR) },
      { key: "products/p/orphan/v.mp4", lastModified: ago(48 * HOUR) },
    ],
  });
  const result = await reconcileDigitalProductStorage({ limit: 25 });
  expect(result.orphansDeleted).toBe(1);
  expect(mockR2.remove.mock.calls.map(([o]) => o.key)).toEqual([
    "products/p/orphan/v.mp4",
  ]);
  expect(uploadFindMany).toHaveBeenCalledWith({
    where: {
      purpose: "PRODUCT_ASSET",
      status: { in: ["OPEN", "ASSEMBLED"] },
      storageKey: { in: ["products/p/live/v.mp4", "products/p/orphan/v.mp4"] },
    },
    select: { storageKey: true },
  });
});

it("selects REJECTED files, PENDING ones unless R2 assembled them inside the window, and an erased creator's in-flight uploads", async () => {
  jest.useFakeTimers({ now: new Date("2026-11-30T12:00:00Z") });
  try {
    assetFindMany.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    await reconcileDigitalProductStorage({ limit: 25 });
    expect(assetFindMany.mock.calls[0][0]).toMatchObject({
      where: {
        createdAt: { lt: new Date("2026-11-29T12:00:00Z") },
        OR: [
          { status: "REJECTED" },
          {
            status: "PENDING",
            NOT: {
              multipartUpload: {
                is: {
                  status: "ASSEMBLED",
                  updatedAt: { gt: new Date("2026-11-27T12:00:00Z") },
                },
              },
            },
          },
          {
            status: "SUPERSEDED",
            multipartUpload: {
              is: { status: { in: ["OPEN", "ASSEMBLED", "ABORTED"] } },
            },
          },
        ],
      },
      orderBy: { createdAt: "asc" },
      take: 25,
    });
  } finally {
    jest.useRealTimers();
  }
});

it("aborts an erased creator's in-flight upload and removes its session row, leaving the SUPERSEDED file to the purge", async () => {
  assetFindMany
    .mockResolvedValueOnce([
      {
        id: "a_erased",
        storageKey: "products/p/up_e/v.mp4",
        status: "SUPERSEDED",
        multipartUpload: upload("up_e", "OPEN"),
      },
      {
        id: "a_erased_fail",
        storageKey: "products/p/up_fail/v.mp4",
        status: "SUPERSEDED",
        multipartUpload: upload("up_fail", "ABORTED"),
      },
    ])
    .mockResolvedValueOnce([]);

  const result = await reconcileDigitalProductStorage({ limit: 25 });

  // The OPEN session is claimed past its window; the one already ABORTED needs no claim.
  expect(events[0]).toMatch(/^claim:.*"in":\["a_erased"\]/);
  expect(events.slice(1, 3).sort()).toEqual(["abort:up_e", "abort:up_fail"]);
  // Only the session whose R2 abort was confirmed goes; the other keeps its upload id.
  expect(uploadDeleteMany).toHaveBeenCalledTimes(1);
  expect(uploadDeleteMany).toHaveBeenCalledWith({
    where: {
      purpose: "PRODUCT_ASSET",
      productAssetId: { in: ["a_erased"] },
      status: "ABORTED",
    },
  });
  // A SUPERSEDED file is neither retired nor deleted here.
  expect(assetUpdateMany).not.toHaveBeenCalled();
  expect(assetDeleteMany).not.toHaveBeenCalled();
  expect(mockR2.remove).not.toHaveBeenCalled();
  expect(result).toMatchObject({ uploadsCleared: 1, failed: 1 });
});

describe("claims only uploads that are still dead", () => {
  const PART = 16 * 1024 * 1024;
  const DAY = 24 * HOUR;
  /** A product session as the selection reads it; OPEN and past its expiry unless overridden. */
  const session = (
    id: string,
    over: { status?: string; expiresAt?: Date; updatedAt?: Date } = {},
  ) => ({
    id: `s_${id}`,
    purpose: "PRODUCT_ASSET",
    storageKey: `products/p/${id}/v.mp4`,
    r2UploadId: `up_${id}`,
    status: over.status ?? "OPEN",
    sizeBytes: 3 * PART,
    partSizeBytes: PART,
    expiresAt: over.expiresAt ?? ago(HOUR),
    updatedAt: over.updatedAt ?? ago(2 * DAY),
  });
  const pending = (id: string, upload: ReturnType<typeof session>) => ({
    id,
    storageKey: upload.storageKey,
    status: "PENDING",
    multipartUpload: upload,
  });
  /** The selection, then the re-read of retired rows answered from the same files. */
  const select = (rows: ReturnType<typeof pending>[]) => {
    assetFindMany
      .mockResolvedValueOnce(rows)
      .mockImplementationOnce(
        async (args: { where: { id: { in: string[] } } }) =>
          rows
            .filter((r) => args.where.id.in.includes(r.id))
            .map((r) => ({ id: r.id, storageKey: r.storageKey })),
      );
  };

  it("completion winning between the selection and the claim: nothing is retired, nothing is deleted", async () => {
    jest.useFakeTimers({
      now: new Date("2026-11-30T12:00:00Z"),
      doNotFake: ["setTimeout", "clearTimeout"],
    });
    try {
      select([pending("a_race", session("race"))]);
      // The seller's complete lands after the read-back: the claim's WHERE no longer matches.
      uploadClaim.mockResolvedValueOnce([]);

      const result = await reconcileDigitalProductStorage({ limit: 25 });

      expect(uploadClaim).toHaveBeenCalledWith({
        where: {
          purpose: "PRODUCT_ASSET",
          productAssetId: { in: ["a_race"] },
          OR: [
            {
              status: "OPEN",
              expiresAt: { lte: new Date("2026-11-30T12:00:00Z") },
            },
            {
              status: "ASSEMBLED",
              updatedAt: { lte: new Date("2026-11-27T12:00:00Z") },
            },
          ],
        },
        data: { status: "ABORTED" },
        select: { productAssetId: true },
      });
      expect(mockR2.abort).not.toHaveBeenCalled();
      expect(assetUpdateMany).not.toHaveBeenCalled();
      expect(mockR2.remove).not.toHaveBeenCalled();
      expect(assetDeleteMany).not.toHaveBeenCalled();
      expect(result).toMatchObject({ uploadsCleared: 0, failed: 0 });
    } finally {
      jest.useRealTimers();
    }
  });

  it("leaves an open session that is not yet past expiresAt, even when its file is old", async () => {
    select([pending("a_young", session("young", { expiresAt: ago(-HOUR) }))]);

    const result = await reconcileDigitalProductStorage({ limit: 25 });

    expect(mockR2.listParts).not.toHaveBeenCalled();
    expect(uploadClaim).not.toHaveBeenCalled();
    expect(uploadUpdateMany).not.toHaveBeenCalled();
    expect(mockR2.abort).not.toHaveBeenCalled();
    expect(assetUpdateMany).not.toHaveBeenCalled();
    expect(mockR2.remove).not.toHaveBeenCalled();
    expect(result).toMatchObject({ uploadsCleared: 0, failed: 0 });
  });

  it("promotes an expired open upload R2 completed, and keeps its file for the seller's verify", async () => {
    select([pending("a_done", session("done"))]);
    mockR2.listParts.mockRejectedValueOnce(
      new R2NoSuchUploadError("products/p/done/v.mp4"),
    );
    mockR2.head.mockResolvedValueOnce({ contentLength: 3 * PART });

    const result = await reconcileDigitalProductStorage({ limit: 25 });

    expect(mockR2.listParts).toHaveBeenCalledWith(
      expect.objectContaining({
        key: "products/p/done/v.mp4",
        bucket: "digital-products",
      }),
    );
    expect(uploadUpdateMany).toHaveBeenCalledWith({
      where: { id: "s_done", status: "OPEN" },
      data: { status: "ASSEMBLED" },
    });
    expect(uploadClaim).not.toHaveBeenCalled();
    expect(mockR2.abort).not.toHaveBeenCalled();
    expect(assetUpdateMany).not.toHaveBeenCalled();
    expect(mockR2.remove).not.toHaveBeenCalled();
    expect(result).toMatchObject({ uploadsCleared: 0, failed: 0 });
  });

  it("defers an expired open upload R2 cannot answer for, with one failure line for the run", async () => {
    select([pending("a_unsure", session("unsure"))]);
    mockR2.listParts.mockRejectedValueOnce(new Error("R2 500"));

    const result = await reconcileDigitalProductStorage({ limit: 25 });

    expect(uploadClaim).not.toHaveBeenCalled();
    expect(mockR2.abort).not.toHaveBeenCalled();
    expect(assetUpdateMany).not.toHaveBeenCalled();
    expect(mockR2.remove).not.toHaveBeenCalled();
    expect(result).toMatchObject({ uploadsCleared: 0, failed: 1 });
    expect(reportSentryError).toHaveBeenCalledTimes(1);
  });

  it("clears an expired open upload R2 still holds unfinished, as before", async () => {
    select([pending("a_open", session("open"))]);

    const result = await reconcileDigitalProductStorage({ limit: 25 });

    expect(events[0]).toMatch(/^claim:.*"in":\["a_open"\]/);
    expect(events[1]).toBe("abort:up_open");
    expect(events[2]).toMatch(/^retire:.*"in":\["a_open"\]/);
    expect(events[3]).toBe("delete:products/p/open/v.mp4");
    expect(assetDeleteMany).toHaveBeenCalledWith({
      where: { id: { in: ["a_open"] }, status: "REJECTED" },
    });
    expect(result).toMatchObject({ uploadsCleared: 1, failed: 0 });
  });
});
