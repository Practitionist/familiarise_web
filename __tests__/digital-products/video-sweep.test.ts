/**
 * @jest-environment node
 */

/**
 * The storage sweep and multipart product uploads: an abandoned upload's R2
 * multipart upload is aborted before its PENDING row is retired, the row is
 * deleted only once both the abort and the object delete are confirmed, and
 * a live session's object is never taken for an orphan. An assembled file
 * waits its own window from assembly for the seller's verify, and an erased
 * creator's in-flight upload is aborted and its session row removed.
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
};
jest.mock("../../lib/storage/r2-client", () => ({
  abortR2MultipartUpload: (o: { uploadId: string }) => mockR2.abort(o),
  deleteR2Object: (o: { key: string }) => mockR2.remove(o),
  listR2Keys: (...a: unknown[]) => mockR2.list(...a),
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
      deleteMany: (a: { where: object }) => uploadDeleteMany(a),
    },
  },
}));

import { reconcileDigitalProductStorage } from "../../lib/digital-products/storage-sweep";

beforeEach(() => {
  jest.clearAllMocks();
  events.length = 0;
  process.env.R2_DIGITAL_PRODUCTS_BUCKET = "digital-products";
  mockR2.list.mockResolvedValue({ keys: [], truncated: false, objects: [] });
});

it("aborts an abandoned multipart upload, then retires the row, deletes the object and then the row", async () => {
  const upload = (r2UploadId: string, status: string) => ({
    storageKey: `products/p/${r2UploadId}/v.mp4`,
    r2UploadId,
    status,
  });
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

  // Sessions closed, then R2 aborts, then the PENDING retire, then object deletes.
  expect(events[0]).toBe(
    `session:${JSON.stringify({
      purpose: "PRODUCT_ASSET",
      productAssetId: { in: ["a_open", "a_fail"] },
      status: { in: ["OPEN", "ASSEMBLED"] },
    })}`,
  );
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
  const upload = (r2UploadId: string, status: string) => ({
    storageKey: `products/p/${r2UploadId}/v.mp4`,
    r2UploadId,
    status,
  });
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

  expect(events[0]).toBe(
    `session:${JSON.stringify({
      purpose: "PRODUCT_ASSET",
      productAssetId: { in: ["a_erased", "a_erased_fail"] },
      status: { in: ["OPEN", "ASSEMBLED"] },
    })}`,
  );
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
