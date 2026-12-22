/**
 * @vitest-environment node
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
import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("../../lib/cron/with-cron-lock", () => ({
  withCronLock: (_job: string, _opts: unknown, fn: () => unknown) => fn(),
  readJobCheckpoint: vi.fn(async () => null),
}));
vi.mock("../../lib/observability/report", () => ({
  reportSentryError: vi.fn(),
}));

const events: string[] = vi.hoisted(() => []);
// Every r2-client call the sweep can make, so no run reaches R2.
const mockR2 = vi.hoisted(() => ({
  /** Upload ids R2 no longer holds; ListParts answers NoSuchUpload for them. */
  closed: new Set<string>(),
  abort: vi.fn(
    async (o: {
      uploadId: string;
      bucket?: string;
    }): Promise<{ success: boolean; error?: string }> => {
      events.push(`abort:${o.uploadId}`);
      if (o.uploadId === "up_fail") return { success: false, error: "R2 500" };
      mockR2.closed.add(o.uploadId);
      return { success: true };
    },
  ),
  remove: vi.fn(async (o: { key: string }) => {
    events.push(`delete:${o.key}`);
    return { success: true };
  }),
  list: vi.fn(),
  listParts: vi.fn(
    async (_o: {
      key: string;
      uploadId: string;
      bucket?: string;
      signal?: AbortSignal;
    }): Promise<
      Array<{ partNumber: number; size: number; etag: string }>
    > => [],
  ),
  head: vi.fn(
    async (_o: {
      key: string;
      bucket?: string;
      signal?: AbortSignal;
    }): Promise<{ contentLength: number } | null> => null,
  ),
}));
vi.mock("../../lib/storage/r2-client", () => ({
  R2NoSuchUploadError: class R2NoSuchUploadError extends Error {},
  abortR2MultipartUpload: (o: { uploadId: string; bucket?: string }) =>
    mockR2.abort(o),
  deleteR2Object: (o: { key: string }) => mockR2.remove(o),
  listR2Keys: (...a: unknown[]) => mockR2.list(...a),
  listR2MultipartParts: (o: {
    key: string;
    uploadId: string;
    bucket?: string;
    signal?: AbortSignal;
  }) => mockR2.listParts(o),
  headR2Object: (o: { key: string }) => mockR2.head(o),
}));

const HOUR = 60 * 60_000;
const ago = (ms: number) => new Date(Date.now() - ms);
const assetFindMany = vi.hoisted(() => vi.fn());
const assetUpdateMany = vi.hoisted(() =>
  vi.fn(async (args: { where: object }) => {
    events.push(`retire:${JSON.stringify(args.where)}`);
    return { count: 1 };
  }),
);
const assetDeleteMany = vi.hoisted(() =>
  vi.fn(async (args: { where: object }) => {
    events.push(`drop-row:${JSON.stringify(args.where)}`);
    return { count: 1 };
  }),
);
const uploadUpdateMany = vi.hoisted(() =>
  vi.fn(async (args: { where: object }) => {
    events.push(`session:${JSON.stringify(args.where)}`);
    return { count: 1 };
  }),
);
/** The sweep's claim: every asset named is taken unless a test says otherwise. */
const uploadClaim = vi.hoisted(() =>
  vi.fn(
    async (args: {
      where: { productAssetId: { in: string[] } };
    }): Promise<{ productAssetId: string }[]> => {
      events.push(`claim:${JSON.stringify(args.where)}`);
      return args.where.productAssetId.in.map((productAssetId) => ({
        productAssetId,
      }));
    },
  ),
);
const uploadFindMany = vi.hoisted(() =>
  vi.fn(async (_a: unknown): Promise<{ storageKey: string }[]> => []),
);
const uploadDeleteMany = vi.hoisted(() =>
  vi.fn(async (args: { where: object }) => {
    events.push(`drop-session:${JSON.stringify(args.where)}`);
    return { count: 1 };
  }),
);
const mockClosedNotice = vi.hoisted(() =>
  vi.fn(async (_tx: unknown, _n: unknown) => {}),
);
vi.mock("../../lib/storage/upload-closed-notice", () => ({
  stageUploadClosedNotice: (tx: unknown, n: unknown) => mockClosedNotice(tx, n),
}));
/** The product fields the sweep reads to tell an abandoned file's uploader. */
const withProduct = vi.hoisted(
  () => (rows: unknown) =>
    Array.isArray(rows)
      ? rows.map((r: Record<string, unknown>) =>
          "status" in r
            ? {
                originalName: `${String(r.id)}.bin`,
                product: {
                  id: "p",
                  title: "Course",
                  organizationId: null,
                  expertProfile: { userId: "expert_1" },
                },
                ...r,
              }
            : r,
        )
      : rows,
);
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    $queryRaw: async () => [],
    // The PENDING retire and the uploader's notice commit together.
    $transaction: (fn: (tx: unknown) => unknown) =>
      fn({
        digitalProductAsset: {
          updateManyAndReturn: async (a: {
            where: { id: { in: string[] } };
          }) => {
            const { count } = await assetUpdateMany(a);
            return count > 0 ? a.where.id.in.map((id) => ({ id })) : [];
          },
        },
      }),
    digitalProductAsset: {
      findMany: async (...a: unknown[]) =>
        withProduct(await assetFindMany(...a)),
      updateMany: (a: { where: object }) => assetUpdateMany(a),
      deleteMany: (a: { where: object }) => assetDeleteMany(a),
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
import { jobOutcome } from "../../lib/cron/job-outcome";
import { reportSentryError } from "../../lib/observability/report";
import { R2NoSuchUploadError } from "../../lib/storage/r2-client";

/** R2 as it behaves: an upload it still holds lists its parts until it is aborted. */
const listHeldParts = async (o: { key: string; uploadId: string }) => {
  if (mockR2.closed.has(o.uploadId)) throw new R2NoSuchUploadError(o.key);
  return [];
};

beforeEach(() => {
  vi.clearAllMocks();
  events.length = 0;
  mockR2.closed.clear();
  mockR2.listParts.mockImplementation(listHeldParts);
  mockR2.head.mockResolvedValue(null);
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

  // R2 no longer holds up_fail, so only up_1 is aborted by its read-back.
  mockR2.closed.add("up_fail");

  const result = await reconcileDigitalProductStorage({ limit: 25 });

  // The read-back's abort, then sessions claimed, then R2 aborts, then the PENDING retire, then object deletes.
  expect(events[0]).toBe("abort:up_1");
  expect(events[1]).toMatch(/^claim:.*"in":\["a_open","a_fail"\]/);
  expect(events.slice(2, 4).sort()).toEqual(["abort:up_1", "abort:up_fail"]);
  expect(events[4]).toMatch(/^retire:.*"in":\["a_open","a_fail","a_single"\]/);
  // Objects go first; a row is dropped only after its object's delete was confirmed.
  const drop = events.findIndex((e) => e.startsWith("drop-row:"));
  expect(events.slice(5, drop).every((e) => e.startsWith("delete:"))).toBe(
    true,
  );
  expect(events.slice(drop)).toEqual([
    expect.stringMatching(/^drop-row:.*"in":\["a_open","a_single","a_done"\]/),
  ]);
  // A completed (REJECTED) session has no upload left to abort.
  expect(mockR2.abort).toHaveBeenCalledTimes(3);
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
  vi.useFakeTimers({ now: new Date("2026-11-30T12:00:00Z") });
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
    vi.useRealTimers();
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

  // The OPEN session is aborted by its read-back and claimed past its window; the one already ABORTED needs no claim.
  expect(events[0]).toBe("abort:up_e");
  expect(events[1]).toMatch(/^claim:.*"in":\["a_erased"\]/);
  expect(events.slice(2, 4).sort()).toEqual(["abort:up_e", "abort:up_fail"]);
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

  it("the session moving on between the read-back and the claim: nothing is retired, nothing is deleted", async () => {
    vi.useFakeTimers({
      now: new Date("2026-11-30T12:00:00Z"),
      toNotFake: ["setTimeout", "clearTimeout"],
    });
    try {
      select([pending("a_race", session("race"))]);
      // Another write moves the session after the read-back: the claim's WHERE no longer matches.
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
      // Only the read-back's abort; no release follows a lost claim.
      expect(mockR2.abort).toHaveBeenCalledTimes(1);
      expect(assetUpdateMany).not.toHaveBeenCalled();
      expect(mockR2.remove).not.toHaveBeenCalled();
      expect(assetDeleteMany).not.toHaveBeenCalled();
      expect(result).toMatchObject({ uploadsCleared: 0, failed: 0 });
    } finally {
      vi.useRealTimers();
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

  const held = [{ partNumber: 1, size: PART, etag: "e" }];
  const inBucket = { bucket: "digital-products" };

  it("a completion that commits between the listing and the abort wins: promoted, neither retired nor deleted", async () => {
    select([pending("a_won", session("won"))]);
    mockR2.listParts.mockResolvedValueOnce(held);
    // The seller's complete commits at R2 first; R2 answers the abort of a completed upload with success.
    mockR2.abort.mockImplementationOnce(async (o) => {
      mockR2.closed.add(o.uploadId);
      mockR2.head.mockResolvedValue({ contentLength: 3 * PART });
      return { success: true };
    });

    const result = await reconcileDigitalProductStorage({ limit: 25 });

    expect(mockR2.abort).toHaveBeenCalledTimes(1);
    expect(mockR2.abort).toHaveBeenCalledWith(
      expect.objectContaining({ uploadId: "up_won", ...inBucket }),
    );
    expect(mockR2.listParts).toHaveBeenCalledTimes(2);
    expect(mockR2.listParts).toHaveBeenLastCalledWith(
      expect.objectContaining({ uploadId: "up_won", ...inBucket }),
    );
    expect(mockR2.head).toHaveBeenCalledWith(
      expect.objectContaining({ key: "products/p/won/v.mp4", ...inBucket }),
    );
    expect(uploadUpdateMany).toHaveBeenCalledWith({
      where: { id: "s_won", status: "OPEN" },
      data: { status: "ASSEMBLED" },
    });
    expect(uploadClaim).not.toHaveBeenCalled();
    expect(assetUpdateMany).not.toHaveBeenCalled();
    expect(mockR2.remove).not.toHaveBeenCalled();
    expect(assetDeleteMany).not.toHaveBeenCalled();
    expect(result).toMatchObject({ uploadsCleared: 0, failed: 0 });
  });

  it("the abort wins: the listing then answers NoSuchUpload, there is no object, and the file is cleared as before", async () => {
    select([pending("a_open", session("open"))]);
    mockR2.listParts.mockResolvedValueOnce(held);

    const result = await reconcileDigitalProductStorage({ limit: 25 });

    // The read-back's abort, then the claim, the release's abort, the retire and the delete.
    expect(events[0]).toBe("abort:up_open");
    expect(events[1]).toMatch(/^claim:.*"in":\["a_open"\]/);
    expect(events[2]).toBe("abort:up_open");
    expect(events[3]).toMatch(/^retire:.*"in":\["a_open"\]/);
    expect(events[4]).toBe("delete:products/p/open/v.mp4");
    expect(mockR2.abort.mock.calls.map(([o]) => o.bucket)).toEqual([
      "digital-products",
      "digital-products",
    ]);
    expect(mockR2.listParts.mock.invocationCallOrder[1]).toBeGreaterThan(
      mockR2.abort.mock.invocationCallOrder[0],
    );
    expect(mockR2.head).toHaveBeenCalledWith(
      expect.objectContaining({ key: "products/p/open/v.mp4", ...inBucket }),
    );
    expect(assetDeleteMany).toHaveBeenCalledWith({
      where: { id: { in: ["a_open"] }, status: "REJECTED" },
    });
    expect(result).toMatchObject({ uploadsCleared: 1, failed: 0 });
  });

  it.each([
    [
      "the abort is refused",
      () => {
        mockR2.abort.mockResolvedValueOnce({
          success: false,
          error: "R2 AbortMultipartUpload failed (503 Service Unavailable)",
        });
      },
    ],
    [
      "the second listing answers 500",
      () => {
        mockR2.listParts.mockRejectedValueOnce(
          new Error("R2 ListParts failed (500 Internal Server Error)"),
        );
      },
    ],
    [
      "the second listing still answers parts",
      () => {
        mockR2.listParts.mockResolvedValueOnce(held);
      },
    ],
    [
      "the HEAD answers 500",
      () => {
        mockR2.head.mockRejectedValueOnce(
          new Error("R2 HEAD failed (500 Internal Server Error)"),
        );
      },
    ],
  ])(
    "when %s, nothing is claimed, retired or deleted, and the run counts one failure",
    async (_label, arrange) => {
      select([pending("a_unsure", session("unsure"))]);
      mockR2.listParts.mockResolvedValueOnce(held);
      arrange();

      const result = await reconcileDigitalProductStorage({ limit: 25 });

      expect(mockR2.abort).toHaveBeenCalledTimes(1);
      expect(mockR2.abort).toHaveBeenCalledWith(
        expect.objectContaining({ uploadId: "up_unsure", ...inBucket }),
      );
      expect(uploadClaim).not.toHaveBeenCalled();
      expect(uploadUpdateMany).not.toHaveBeenCalled();
      expect(assetUpdateMany).not.toHaveBeenCalled();
      expect(mockR2.remove).not.toHaveBeenCalled();
      expect(result).toMatchObject({ uploadsCleared: 0, failed: 1 });
      expect(reportSentryError).toHaveBeenCalledTimes(1);
    },
  );

  it("a second listing that never answers is cut at the run's read-back budget: nothing is claimed, retired or deleted", async () => {
    vi.useFakeTimers({ now: new Date("2026-11-30T12:00:00Z") });
    try {
      select([pending("a_hang", session("hang"))]);
      mockR2.listParts.mockResolvedValueOnce(held).mockImplementationOnce(
        ({ signal }) =>
          new Promise((_resolve, reject) => {
            signal?.addEventListener(
              "abort",
              () => reject(new Error("R2 ListParts timed out")),
              { once: true },
            );
          }),
      );

      const run = reconcileDigitalProductStorage({ limit: 25 });
      await vi.advanceTimersByTimeAsync(10_000);
      const result = await run;

      expect(uploadClaim).not.toHaveBeenCalled();
      expect(uploadUpdateMany).not.toHaveBeenCalled();
      expect(assetUpdateMany).not.toHaveBeenCalled();
      expect(mockR2.remove).not.toHaveBeenCalled();
      expect(result).toMatchObject({ uploadsCleared: 0, failed: 1 });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("dead uploads R2 cannot settle", () => {
  const PART = 16 * 1024 * 1024;
  const stuck = (id: string) => ({
    id,
    storageKey: `products/p/${id}/v.mp4`,
    status: "PENDING",
    multipartUpload: {
      id: `s_${id}`,
      purpose: "PRODUCT_ASSET",
      storageKey: `products/p/${id}/v.mp4`,
      r2UploadId: `up_${id}`,
      status: "OPEN",
      sizeBytes: 3 * PART,
      partSizeBytes: PART,
      expiresAt: ago(HOUR),
      updatedAt: ago(48 * HOUR),
    },
  });

  it("a full page of uploads R2 cannot answer for does not keep the run from the files behind it", async () => {
    const head = [stuck("a_stuck1"), stuck("a_stuck2")];
    const behind = stuck("a_behind");
    const all = [...head, behind];
    assetFindMany.mockImplementation(
      async (args: {
        where: { OR?: unknown; id?: { in?: string[]; notIn?: string[] } };
      }) => {
        if (args.where.OR) {
          const skip = args.where.id?.notIn ?? [];
          return all.filter((r) => !skip.includes(r.id)).slice(0, 2);
        }
        const ids = args.where.id?.in ?? [];
        return all
          .filter((r) => ids.includes(r.id))
          .map((r) => ({ id: r.id, storageKey: r.storageKey }));
      },
    );
    mockR2.listParts.mockImplementation(async (o) => {
      if (o.uploadId !== "up_a_behind") throw new Error("R2 500");
      return listHeldParts(o);
    });

    const result = await reconcileDigitalProductStorage({ limit: 2 });

    expect(uploadClaim).toHaveBeenCalledTimes(1);
    expect(uploadClaim.mock.calls[0][0].where.productAssetId.in).toEqual([
      "a_behind",
    ]);
    expect(events).toContainEqual(
      expect.stringMatching(/^retire:.*"in":\["a_behind"\]/),
    );
    // Only the file the second page retired is told, and once.
    expect(
      mockClosedNotice.mock.calls.map(
        ([, n]) => (n as { entityId: string }).entityId,
      ),
    ).toEqual(["a_behind"]);
    expect(result).toMatchObject({ uploadsCleared: 1, failed: 2 });
  });

  it("does not count a file whose cleanup R2 refused, so a page of them leaves room for the files behind", async () => {
    const failing = (id: string) => ({
      id,
      storageKey: `products/p/${id}/v.mp4`,
      status: "REJECTED",
      multipartUpload: {
        ...stuck(id).multipartUpload,
        r2UploadId: "up_fail",
        status: "ABORTED",
      },
    });
    const all = [failing("a_fail1"), failing("a_fail2"), stuck("a_behind")];
    assetFindMany.mockImplementation(
      async (args: {
        where: { OR?: unknown; id?: { in?: string[]; notIn?: string[] } };
      }) => {
        if (args.where.OR) {
          const skip = args.where.id?.notIn ?? [];
          return all.filter((r) => !skip.includes(r.id)).slice(0, 2);
        }
        const ids = args.where.id?.in ?? [];
        return all
          .filter((r) => ids.includes(r.id))
          .map((r) => ({ id: r.id, storageKey: r.storageKey }));
      },
    );

    const result = await reconcileDigitalProductStorage({ limit: 2 });

    expect(uploadClaim).toHaveBeenCalledTimes(1);
    expect(uploadClaim.mock.calls[0][0].where.productAssetId.in).toEqual([
      "a_behind",
    ]);
    expect(assetDeleteMany).toHaveBeenLastCalledWith({
      where: { id: { in: ["a_behind"] }, status: "REJECTED" },
    });
    expect(result.failed).toBe(2);
  });
});

describe("a bucket page that looks wrong is refused", () => {
  const OLD = 48 * HOUR;
  /** One listed page; `named` are the keys an asset row holds. */
  const listPage = (
    ages: Record<string, number>,
    named: string[],
    truncated = false,
  ) => {
    const keys = Object.keys(ages);
    mockR2.list.mockResolvedValue({
      keys,
      truncated,
      objects: keys.map((key) => ({ key, lastModified: ago(ages[key]) })),
    });
    assetFindMany.mockImplementation(
      async (a: { where: { storageKey?: { in: string[] } } }) =>
        named
          .filter((key) => a.where.storageKey?.in.includes(key))
          .map((storageKey) => ({ storageKey })),
    );
  };
  afterEach(() => assetFindMany.mockReset());

  it("deletes nothing when no row names any key, records it, reports once and moves past the page", async () => {
    listPage(
      { "products/p/x/v.mp4": OLD, "products/p/y/v.mp4": HOUR },
      [],
      true,
    );

    const result = await reconcileDigitalProductStorage();

    expect(mockR2.remove).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      orphansDeleted: 0,
      orphanPageRefused:
        "no row names any of the page's 1 old keys (the first page)",
      checkpoint: "products/p/y/v.mp4",
    });
    expect(jobOutcome(result)).toBe("failure");
    expect(reportSentryError).toHaveBeenCalledTimes(1);
    expect(reportSentryError).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "reconcile-digital-product-storage: a refused bucket page",
      }),
      expect.objectContaining({
        extra: expect.objectContaining({
          orphanPageRefused: result.orphanPageRefused,
        }),
      }),
    );
  });

  it("deletes a minority of orphans", async () => {
    listPage(
      {
        "products/p/a/v.mp4": OLD,
        "products/p/b/v.mp4": OLD,
        "products/p/x/v.mp4": OLD,
      },
      ["products/p/a/v.mp4", "products/p/b/v.mp4"],
    );

    const result = await reconcileDigitalProductStorage();

    expect(mockR2.remove.mock.calls.map(([o]) => o.key)).toEqual([
      "products/p/x/v.mp4",
    ]);
    expect(result).toMatchObject({
      orphansDeleted: 1,
      orphanPageRefused: null,
    });
    expect(jobOutcome(result)).toBe("success");
    expect(reportSentryError).not.toHaveBeenCalled();
  });

  it("judges the majority over the old keys, so new uploads do not dilute it", async () => {
    listPage(
      {
        "products/p/a/v.mp4": OLD,
        "products/p/x/v.mp4": OLD,
        "products/p/y/v.mp4": OLD,
        "products/p/n1/v.mp4": HOUR,
        "products/p/n2/v.mp4": HOUR,
      },
      ["products/p/a/v.mp4", "products/p/n1/v.mp4", "products/p/n2/v.mp4"],
    );

    const result = await reconcileDigitalProductStorage();

    expect(mockR2.remove).not.toHaveBeenCalled();
    expect(result.orphanPageRefused).toBe(
      "2 of the page's 3 old keys would be deleted (the first page)",
    );
  });
});
