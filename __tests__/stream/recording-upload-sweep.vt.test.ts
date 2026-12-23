/**
 * @vitest-environment node
 */

/** The expire-recordings storage arms: abandoned upload sessions and one page of the recordings bucket. */

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
type Where = Record<string, unknown> & {
  status?: unknown;
  storageKey?: { in: string[] };
  storagePath?: { in?: string[] };
};
type Row = Record<string, unknown>;

const store = vi.hoisted(() => ({
  expired: [] as Row[],
  unverified: [] as Row[],
  settled: [] as Row[],
  liveKeys: [] as string[],
  recordingPaths: [] as string[],
  transferring: [] as { id: string; transferAttempts: number }[],
  namedLookupError: null as Error | null,
  /** Runs after the recording-path lookup reads, as a verify committing between the reads would. */
  afterRecordingLookup: null as null | (() => void),
}));
type Snapshot = Pick<
  typeof store,
  "liveKeys" | "recordingPaths" | "transferring"
>;
/** What a repeatable-read transaction reads: the rows as they stood when it began. */
const mockView = vi.hoisted(() => ({ snapshot: null as Snapshot | null }));
const mockSnapshotOf = vi.hoisted(() => (): Snapshot => ({
  liveKeys: [...store.liveKeys],
  recordingPaths: [...store.recordingPaths],
  transferring: [...store.transferring],
}));
const casCount = vi.hoisted(() => ({ value: 1 }));

const mockUploads = vi.hoisted(() => ({
  findMany: vi.fn(async ({ where }: { where: Where }) => {
    if (where.storageKey) {
      return (mockView.snapshot ?? store).liveKeys
        .filter((k) => where.storageKey?.in.includes(k))
        .map((storageKey) => ({ storageKey }));
    }
    if (where.status === "ASSEMBLED") return store.unverified;
    const statuses = (where.status as { in?: string[] } | undefined)?.in ?? [];
    return statuses.includes("DONE") ? store.settled : store.expired;
  }),
  updateMany: vi.fn(async function (_args: unknown) {
    return { count: casCount.value };
  }),
  findUnique: vi.fn(async (_args: unknown) => null as Row | null),
  deleteMany: vi.fn(async function ({
    where,
  }: {
    where: { id: { in: string[] } };
  }) {
    return {
      count: where.id.in.length,
    };
  }),
}));
const mockRecordings = vi.hoisted(() => ({
  findMany: vi.fn(async ({ where }: { where: Where }) => {
    const paths = where.storagePath?.in;
    const view = mockView.snapshot ?? store;
    if (paths) {
      if (store.namedLookupError) throw store.namedLookupError;
      const found = view.recordingPaths
        .filter((p) => paths.includes(p))
        .map((storagePath) => ({ storagePath }));
      store.afterRecordingLookup?.();
      return found;
    }
    if (where.status === "TRANSFERRING") return view.transferring;
    return [];
  }),
  updateMany: vi.fn(async function (_args: unknown) {
    return { count: 0 };
  }),
}));
vi.mock("@/lib/prisma", () => {
  const client = {
    organization: { findMany: async () => [] },
    recording: {
      findMany: (a: never) => mockRecordings.findMany(a),
      updateMany: (a: never) => mockRecordings.updateMany(a),
    },
    multipartUpload: {
      findMany: (a: never) => mockUploads.findMany(a),
      updateMany: (a: never) => mockUploads.updateMany(a),
      findUnique: (a: never) => mockUploads.findUnique(a),
      deleteMany: (a: never) => mockUploads.deleteMany(a),
    },
    $executeRaw: async () => 0,
    // A repeatable-read transaction reads through its own client, bound to the rows as they stood when it began.
    $transaction: async (
      fn: (tx: unknown) => unknown,
      opts?: { isolationLevel?: string },
    ) => {
      if (opts?.isolationLevel !== "RepeatableRead") return fn(client);
      const snapshot = mockSnapshotOf();
      const inSnapshot =
        <A>(read: (a: A) => unknown) =>
        (a: A) => {
          mockView.snapshot = snapshot;
          try {
            return read(a);
          } finally {
            mockView.snapshot = null;
          }
        };
      return fn({
        ...client,
        recording: {
          ...client.recording,
          findMany: inSnapshot((a: never) => mockRecordings.findMany(a)),
        },
        multipartUpload: {
          ...client.multipartUpload,
          findMany: inSnapshot((a: never) => mockUploads.findMany(a)),
        },
      });
    },
  };
  return { __esModule: true, default: client };
});

const checkpoint = vi.hoisted(() => ({ saved: null as string | null }));
vi.mock("@/lib/cron/with-cron-lock", () => ({
  readJobCheckpoint: async () => checkpoint.saved,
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
const mockClosedNotice = vi.hoisted(() =>
  vi.fn(async (..._a: unknown[]) => {}),
);
vi.mock("@/lib/storage/upload-closed-notice", () => ({
  stageRecordingUploadClosedNotice: (...a: unknown[]) => mockClosedNotice(...a),
}));
const mockVerify = vi.hoisted(() => vi.fn());
vi.mock("@/lib/stream/recording-upload", () => ({
  verifyRecordingUpload: (...a: unknown[]) => mockVerify(...a),
}));

const r2 = vi.hoisted(() => ({
  page: {
    keys: [] as string[],
    truncated: false,
    objects: [] as { key: string; lastModified: Date | null }[],
  },
  listError: null as Error | null,
  /** Upload ids R2 no longer holds; ListParts answers NoSuchUpload for them. */
  closed: new Set<string>(),
  abort: vi.fn(async function (_o: {
    key: string;
    uploadId: string;
    signal?: AbortSignal;
  }): Promise<{ success: boolean; error?: string }> {
    return { success: true };
  }),
  delete: vi.fn(async function (_o: {
    key: string;
    signal?: AbortSignal;
  }): Promise<{ success: boolean; error?: string }> {
    return { success: true };
  }),
  list: vi.fn(),
  listParts: vi.fn(
    async (_o: {
      key: string;
      uploadId: string;
      signal?: AbortSignal;
    }): Promise<
      Array<{ partNumber: number; size: number; etag: string }>
    > => [],
  ),
  head: vi.fn(
    async (_o: {
      key: string;
      signal?: AbortSignal;
    }): Promise<{ contentLength: number } | null> => null,
  ),
}));
vi.mock("@/lib/storage/r2-client", async () => ({
  ...(await vi.importActual<typeof import("@/lib/storage/r2-client")>(
    "@/lib/storage/r2-client",
  )),
  listR2MultipartParts: (o: {
    key: string;
    uploadId: string;
    signal?: AbortSignal;
  }) => r2.listParts(o),
  headR2Object: (o: { key: string; signal?: AbortSignal }) => r2.head(o),
  abortR2MultipartUpload: (o: {
    key: string;
    uploadId: string;
    signal?: AbortSignal;
  }) => r2.abort(o),
  deleteR2Object: (o: { key: string; signal?: AbortSignal }) => r2.delete(o),
  listR2Keys: async (o: unknown) => {
    r2.list(o);
    if (r2.listError) throw r2.listError;
    return r2.page;
  },
}));

import { reportSentryMessage } from "@/lib/observability/report";
import { CLEANUP_JOB_BUILDERS } from "@/lib/cron/cleanup-registry";
import { R2NoSuchUploadError } from "@/lib/storage/r2-client";
import { expireRecordings } from "@/lib/stream/recording-retention";

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const ago = (ms: number) => new Date(Date.now() - ms);
const R2_ENV = {
  R2_S3_ENDPOINT: "https://r2.example.test",
  R2_BUCKET: "recordings",
  R2_ACCESS_KEY_ID: "id",
  R2_SECRET_ACCESS_KEY: "secret",
};

const session = (id: string, over: Row = {}): Row => ({
  id,
  status: "OPEN",
  storageKey: `recordings/r-${id}/upload-${id}.mp4`,
  r2UploadId: `u-${id}`,
  sizeBytes: 100,
  partSizeBytes: 16 * 1024 * 1024,
  originalName: "s.mp4",
  occurrenceId: "occ-1",
  recordingId: `r-${id}`,
  uploadedById: "host-1",
  rejectReason: null,
  expiresAt: ago(MIN),
  createdAt: ago(DAY),
  ...over,
});
const obj = (key: string, age: number | null) => ({
  key,
  lastModified: age === null ? null : ago(age),
});
const listPage = (objects: { key: string; lastModified: Date | null }[]) => {
  r2.page = { keys: objects.map((o) => o.key), truncated: false, objects };
};
const deletedKeys = () => r2.delete.mock.calls.map(([o]) => o.key);
const part = { partNumber: 1, size: 100, etag: "e" };
/** R2 as it behaves: an upload it still holds lists its parts until it is aborted. */
const listHeldParts = async (o: { key: string; uploadId: string }) => {
  if (r2.closed.has(o.uploadId)) throw new R2NoSuchUploadError(o.key);
  return [];
};
const abortHeldUpload = async (o: { uploadId: string }) => {
  r2.closed.add(o.uploadId);
  return { success: true };
};
const failureReports = () =>
  (reportSentryMessage as Mock).mock.calls.filter(([, ctx]) =>
    (ctx as { fingerprint: string[] }).fingerprint.includes("failures"),
  );

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(process.env, R2_ENV);
  Object.assign(store, {
    expired: [],
    unverified: [],
    settled: [],
    liveKeys: [],
    recordingPaths: [],
    transferring: [],
    namedLookupError: null,
    afterRecordingLookup: null,
  });
  mockView.snapshot = null;
  casCount.value = 1;
  checkpoint.saved = null;
  r2.listError = null;
  listPage([]);
  r2.closed.clear();
  r2.abort.mockImplementation(abortHeldUpload);
  r2.delete.mockResolvedValue({ success: true });
  r2.listParts.mockImplementation(listHeldParts);
  r2.head.mockResolvedValue(null);
});
afterAll(() => {
  for (const name of Object.keys(R2_ENV)) delete process.env[name];
});

describe("expired upload sessions", () => {
  it("selects OPEN uploads past expiresAt or ASSEMBLED ones assembled over 3 days ago, and CAS-aborts each before releasing R2", async () => {
    store.expired = [session("s1"), session("s2", { status: "ASSEMBLED" })];

    const result = await expireRecordings();

    const where = mockUploads.findMany.mock.calls[0][0].where;
    const expiredWhere = {
      purpose: "SESSION_RECORDING",
      OR: [
        { status: "OPEN", expiresAt: { lte: expect.any(Date) } },
        { status: "ASSEMBLED", updatedAt: { lte: expect.any(Date) } },
      ],
    };
    expect(where).toEqual(expiredWhere);
    const assembledBefore = (
      where as { OR: Array<{ updatedAt?: { lte: Date } }> }
    ).OR[1].updatedAt?.lte;
    expect(
      Date.now() - (assembledBefore?.getTime() ?? 0),
    ).toBeGreaterThanOrEqual(3 * DAY);
    expect(mockUploads.updateMany).toHaveBeenCalledWith({
      where: { ...expiredWhere, id: "s1" },
      data: { status: "ABORTED" },
    });
    expect(r2.abort).toHaveBeenCalledWith({
      key: "recordings/r-s1/upload-s1.mp4",
      uploadId: "u-s1",
      signal: expect.any(AbortSignal),
    });
    expect(deletedKeys()).toEqual([
      "recordings/r-s1/upload-s1.mp4",
      "recordings/r-s2/upload-s2.mp4",
    ]);
    // Only the OPEN session is aborted at R2 and read back first; an expired ASSEMBLED one is reaped as it stands.
    expect(r2.listParts).toHaveBeenCalledTimes(2);
    expect(r2.listParts).toHaveBeenCalledWith({
      key: "recordings/r-s1/upload-s1.mp4",
      uploadId: "u-s1",
      signal: expect.any(AbortSignal),
    });
    expect(r2.head).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ uploadsAborted: 2, failed: 0 });
  });

  it("releases no storage when the CAS loses to a verify or a cancel", async () => {
    store.expired = [session("s1")];
    casCount.value = 0;

    const result = await expireRecordings();

    // Only the read-back's abort, which closed the upload at R2 before the CAS.
    expect(r2.abort).toHaveBeenCalledTimes(1);
    expect(r2.delete).not.toHaveBeenCalled();
    expect(result.uploadsAborted).toBe(0);
    expect(mockClosedNotice).not.toHaveBeenCalled();
  });

  it("tells the uploader of each reaped session once, in the transaction of its CAS", async () => {
    store.expired = [session("s1"), session("s2", { status: "ASSEMBLED" })];

    await expireRecordings();

    expect(
      mockClosedNotice.mock.calls.map(([, s, closed]) => [
        (s as Row).id,
        closed,
      ]),
    ).toEqual([
      ["s1", { outcome: "expired" }],
      ["s2", { outcome: "expired" }],
    ]);
  });

  it("a failed R2 abort leaves the row ABORTED and undeleted for the settled arm", async () => {
    store.expired = [session("s1")];
    // The read-back's abort closes the upload; the release's abort is refused.
    r2.abort
      .mockImplementationOnce(abortHeldUpload)
      .mockResolvedValueOnce({ success: false, error: "HTTP 503" });

    const first = await expireRecordings();

    // One CAS, no write back to OPEN and no row delete; the upload-window suite covers the retry a day later.
    expect(mockUploads.updateMany).toHaveBeenCalledTimes(1);
    expect(mockUploads.deleteMany).not.toHaveBeenCalled();
    expect(first).toMatchObject({ uploadsAborted: 1, failed: 1 });
  });
});

describe("an expired OPEN upload is read back from R2 before it is reaped", () => {
  const promoteCas = {
    where: { id: "s1", status: "OPEN" },
    data: { status: "ASSEMBLED" },
  };
  const abortedCas = () =>
    mockUploads.updateMany.mock.calls.filter(
      ([a]) => (a as { data: { status?: string } }).data.status === "ABORTED",
    );

  it("R2 completed it and the invocation stopped before the CAS: the sweep promotes the row, deletes nothing, and a later run verifies it", async () => {
    store.expired = [session("s1")];
    r2.listParts.mockRejectedValue(new R2NoSuchUploadError("s1"));
    r2.head.mockResolvedValue({ contentLength: 100 });

    const first = await expireRecordings();

    expect(r2.head).toHaveBeenCalledWith({
      key: "recordings/r-s1/upload-s1.mp4",
      signal: expect.any(AbortSignal),
    });
    expect(mockUploads.updateMany).toHaveBeenCalledWith(promoteCas);
    expect(abortedCas()).toEqual([]);
    expect(r2.abort).not.toHaveBeenCalled();
    expect(r2.delete).not.toHaveBeenCalled();
    expect(first).toMatchObject({ uploadsAborted: 0, failed: 0 });

    vi.clearAllMocks();
    store.expired = [];
    store.unverified = [
      session("s1", { status: "ASSEMBLED", updatedAt: ago(11 * MIN) }),
    ];
    mockVerify.mockResolvedValue({ kind: "done", recordingId: "r-s1" });

    const second = await expireRecordings();

    expect(mockVerify).toHaveBeenCalledTimes(1);
    expect(r2.delete).not.toHaveBeenCalled();
    expect(second).toMatchObject({ uploadsVerified: 1, failed: 0 });
  });

  it.each([
    ["no object", null],
    ["an object of another size", { contentLength: 99 }],
  ])(
    "a vanished upload with %s is reaped through the expiry CAS",
    async (_label, head) => {
      store.expired = [session("s1")];
      r2.listParts.mockRejectedValue(new R2NoSuchUploadError("s1"));
      r2.head.mockResolvedValue(head);

      const result = await expireRecordings();

      expect(mockUploads.updateMany).not.toHaveBeenCalledWith(promoteCas);
      expect(abortedCas()).toEqual([
        [
          {
            where: expect.objectContaining({ id: "s1", OR: expect.any(Array) }),
            data: { status: "ABORTED" },
          },
        ],
      ]);
      expect(deletedKeys()).toEqual(["recordings/r-s1/upload-s1.mp4"]);
      expect(result).toMatchObject({ uploadsAborted: 1, failed: 0 });
    },
  );

  it.each([
    [
      "ListParts answers 500",
      () => {
        r2.listParts.mockRejectedValueOnce(
          new Error("R2 ListParts failed (500 Internal Server Error)"),
        );
      },
      "upload s1: R2 ListParts failed (500 Internal Server Error)",
    ],
    [
      "HEAD answers 500",
      () => {
        r2.listParts.mockRejectedValueOnce(new R2NoSuchUploadError("s1"));
        r2.head.mockRejectedValueOnce(
          new Error("R2 HEAD failed (500 Internal Server Error)"),
        );
      },
      "upload s1: R2 HEAD failed (500 Internal Server Error)",
    ],
  ])(
    "when %s it reaps nothing, counts one failure, and the next run decides",
    async (_label, arrange, line) => {
      store.expired = [session("s1")];
      arrange();

      const first = await expireRecordings();

      expect(mockUploads.updateMany).not.toHaveBeenCalled();
      expect(r2.abort).not.toHaveBeenCalled();
      expect(r2.delete).not.toHaveBeenCalled();
      expect(first.errors).toEqual([line]);
      expect(first).toMatchObject({ uploadsAborted: 0, failed: 1 });
      expect(failureReports()).toHaveLength(1);

      vi.clearAllMocks();

      const second = await expireRecordings();

      expect(abortedCas()).toHaveLength(1);
      expect(second).toMatchObject({ uploadsAborted: 1, failed: 0 });
    },
  );
});

describe("an expired OPEN upload R2 still lists is aborted there before the row or the object is touched", () => {
  const promoteCas = {
    where: { id: "s1", status: "OPEN" },
    data: { status: "ASSEMBLED" },
  };
  const abortedCas = () =>
    mockUploads.updateMany.mock.calls.filter(
      ([a]) => (a as { data: { status?: string } }).data.status === "ABORTED",
    );

  it("a completion that commits between the listing and the abort wins: the row is promoted, nothing is deleted or counted as aborted", async () => {
    store.expired = [session("s1")];
    r2.listParts.mockResolvedValueOnce([part]);
    // The browser's complete commits at R2 first; R2 answers the abort of a completed upload with success.
    r2.abort.mockImplementationOnce(async (o) => {
      r2.closed.add(o.uploadId);
      r2.head.mockResolvedValue({ contentLength: 100 });
      return { success: true };
    });

    const result = await expireRecordings();

    expect(r2.listParts).toHaveBeenCalledTimes(2);
    expect(r2.abort).toHaveBeenCalledTimes(1);
    expect(mockUploads.updateMany).toHaveBeenCalledWith(promoteCas);
    expect(abortedCas()).toEqual([]);
    expect(r2.delete).not.toHaveBeenCalled();
    expect(result).toMatchObject({ uploadsAborted: 0, failed: 0 });
  });

  it("the abort wins: the listing then answers NoSuchUpload, there is no object, and the row is reaped as before", async () => {
    store.expired = [session("s1")];
    r2.listParts.mockResolvedValueOnce([part]);

    const result = await expireRecordings();

    const [abortAt] = r2.abort.mock.invocationCallOrder;
    const [, secondListAt] = r2.listParts.mock.invocationCallOrder;
    const [headAt] = r2.head.mock.invocationCallOrder;
    const [casAt] = mockUploads.updateMany.mock.invocationCallOrder;
    const [deleteAt] = r2.delete.mock.invocationCallOrder;
    expect(abortAt).toBeLessThan(secondListAt);
    expect(secondListAt).toBeLessThan(headAt);
    expect(headAt).toBeLessThan(casAt);
    expect(casAt).toBeLessThan(deleteAt);
    expect(abortedCas()).toHaveLength(1);
    expect(mockUploads.updateMany).not.toHaveBeenCalledWith(promoteCas);
    expect(deletedKeys()).toEqual(["recordings/r-s1/upload-s1.mp4"]);
    expect(result).toMatchObject({ uploadsAborted: 1, failed: 0 });
  });

  it.each([
    [
      "the abort is refused",
      () => {
        r2.abort.mockResolvedValueOnce({
          success: false,
          error: "R2 AbortMultipartUpload failed (503 Service Unavailable)",
        });
      },
      "upload s1: R2 AbortMultipartUpload failed (503 Service Unavailable)",
    ],
    [
      "the second listing answers 500",
      () => {
        r2.listParts.mockRejectedValueOnce(
          new Error("R2 ListParts failed (500 Internal Server Error)"),
        );
      },
      "upload s1: R2 ListParts failed (500 Internal Server Error)",
    ],
    [
      "the second listing still answers parts",
      () => {
        r2.listParts.mockResolvedValueOnce([part]);
      },
      "upload s1: R2 still lists the upload after its abort",
    ],
    [
      "the HEAD answers 500",
      () => {
        r2.head.mockRejectedValueOnce(
          new Error("R2 HEAD failed (500 Internal Server Error)"),
        );
      },
      "upload s1: R2 HEAD failed (500 Internal Server Error)",
    ],
  ])(
    "when %s, nothing is deleted, the row stays OPEN and the run counts one failure",
    async (_label, arrange, line) => {
      store.expired = [session("s1")];
      r2.listParts.mockResolvedValueOnce([part]);
      arrange();

      const result = await expireRecordings();

      expect(mockUploads.updateMany).not.toHaveBeenCalled();
      expect(r2.delete).not.toHaveBeenCalled();
      expect(result.errors).toEqual([line]);
      expect(result).toMatchObject({ uploadsAborted: 0, failed: 1 });
      expect(failureReports()).toHaveLength(1);
    },
  );
});

describe("assembled uploads no browser verified", () => {
  it("selects ASSEMBLED sessions unchanged for 10 minutes, whatever their session TTL, and verifies each as its uploader", async () => {
    const s = session("s1", {
      status: "ASSEMBLED",
      expiresAt: new Date(Date.now() + DAY),
    });
    store.unverified = [s];
    mockVerify.mockResolvedValue({ kind: "done", recordingId: "r-s1" });

    const result = await expireRecordings();

    const call = mockUploads.findMany.mock.calls.find(
      ([a]) => (a as { where: Where }).where.status === "ASSEMBLED",
    );
    const where = (
      call?.[0] as { where: Record<string, { gt?: Date; lt?: Date }> }
    ).where;
    expect(where.purpose).toBe("SESSION_RECORDING");
    expect(where).not.toHaveProperty("expiresAt");
    expect(
      Date.now() - (where.updatedAt.lt?.getTime() ?? 0),
    ).toBeGreaterThanOrEqual(10 * MIN);
    // The sweep verifies after the uploader left, so a rejection tells them.
    expect(mockVerify).toHaveBeenCalledWith(s, "host-1", {
      notifyUploader: true,
    });
    expect(result).toMatchObject({ uploadsVerified: 1, failed: 0 });
  });

  it("aborts an upload whose uploader is gone instead of verifying it", async () => {
    store.unverified = [
      session("s1", {
        status: "ASSEMBLED",
        uploadedById: null,
        expiresAt: new Date(Date.now() + DAY),
      }),
    ];

    const result = await expireRecordings();

    expect(mockVerify).not.toHaveBeenCalled();
    expect(mockUploads.updateMany).toHaveBeenCalledWith({
      where: { id: "s1", status: "ASSEMBLED", uploadedById: null },
      data: { status: "ABORTED" },
    });
    expect(deletedKeys()).toEqual(["recordings/r-s1/upload-s1.mp4"]);
    expect(result.uploadsAborted).toBe(1);
    // No uploader is left to tell.
    expect(mockClosedNotice).not.toHaveBeenCalled();
  });

  it("counts no failure when the route's verify took the recording first", async () => {
    store.unverified = [
      session("s1", {
        status: "ASSEMBLED",
        expiresAt: new Date(Date.now() + DAY),
      }),
    ];
    mockVerify.mockRejectedValue(
      Object.assign(new Error("Unique constraint failed"), { code: "P2002" }),
    );

    const result = await expireRecordings();

    expect(result).toMatchObject({
      uploadsVerified: 0,
      failed: 0,
      success: true,
    });
  });

  it.each([
    [
      "rejected",
      { kind: "rejected", reason: "NOT_MP4" },
      { uploadsRejected: 1 },
    ],
    [
      "refused by a gate",
      { kind: "refused", code: "FORBIDDEN" },
      { uploadsAborted: 1 },
    ],
    ["closed", { kind: "closed" }, { uploadsVerified: 0, uploadsAborted: 0 }],
  ])("tallies a verify that %s", async (_label, outcome, tally) => {
    store.unverified = [
      session("s1", {
        status: "ASSEMBLED",
        expiresAt: new Date(Date.now() + DAY),
      }),
    ];
    mockVerify.mockResolvedValue(outcome);

    const result = await expireRecordings();

    expect(result).toMatchObject({ ...tally, failed: 0 });
  });
});

describe("settled upload rows", () => {
  it("deletes DONE rows without R2 and keeps an ABORTED or REJECTED row whose storage is not confirmed gone", async () => {
    store.settled = [
      session("done", { status: "DONE" }),
      session("gone", { status: "REJECTED" }),
      session("stuck", { status: "ABORTED" }),
    ];
    r2.delete.mockImplementation(async ({ key }) =>
      key.includes("stuck")
        ? { success: false, error: "HTTP 500" }
        : { success: true },
    );

    const result = await expireRecordings();

    const where = mockUploads.findMany.mock.calls.find(([a]) =>
      (
        (a as { where: Where }).where.status as { in?: string[] } | undefined
      )?.in?.includes("DONE"),
    )?.[0] as { where: { updatedAt: { lt: Date } } };
    expect(
      Date.now() - where.where.updatedAt.lt.getTime(),
    ).toBeGreaterThanOrEqual(DAY);
    expect(r2.abort).toHaveBeenCalledTimes(2);
    expect(mockUploads.deleteMany).toHaveBeenCalledWith({
      where: {
        id: { in: ["done", "gone"] },
        status: { in: ["DONE", "REJECTED", "ABORTED"] },
      },
    });
    // The kept row is requeued behind the rest.
    expect(mockUploads.updateMany).toHaveBeenCalledWith({
      where: { id: "stuck", status: "ABORTED" },
      data: { updatedAt: expect.any(Date) },
    });
    expect(result).toMatchObject({ uploadRowsDeleted: 2, failed: 1 });
  });
});

describe("recordings bucket orphan page", () => {
  const OLD = 3 * DAY;
  const YOUNG = DAY;

  it("keeps every named or young object, and deletes only old unnamed ones", async () => {
    listPage([
      obj("recordings/0190a000-0000-7000-8000-000000000001/attempt-1.mp4", OLD),
      obj("recordings/b/upload-s.mp4", OLD),
      obj("recordings/0190a000-0000-7000-8000-000000000002/attempt-2.mp4", OLD),
      obj("recordings/0190a000-0000-7000-8000-000000000002/attempt-3.mp4", OLD),
      obj(
        "recordings/0190a000-0000-7000-8000-000000000003/attempt-1.mp4",
        YOUNG,
      ),
      obj("recordings/0190a000-0000-7000-8000-000000000004/attempt-1.mp4", OLD),
      obj("recordings/f/attempt-1.mp4", null),
      obj("recordings/0190a000-0000-7000-8000-000000000005/attempt-4.mp4", OLD),
    ]);
    store.recordingPaths = [
      "recordings/0190a000-0000-7000-8000-000000000001/attempt-1.mp4",
      "recordings/0190a000-0000-7000-8000-000000000005/attempt-4.mp4",
    ];
    store.liveKeys = ["recordings/b/upload-s.mp4"];
    store.transferring = [
      { id: "0190a000-0000-7000-8000-000000000002", transferAttempts: 3 },
    ];

    const result = await expireRecordings();

    expect(r2.list).toHaveBeenCalledWith(
      expect.objectContaining({ prefix: "recordings/", maxKeys: 200 }),
    );
    // The TRANSFERRING lookup is by the ids the attempt keys carry; "f" is no id.
    expect(mockRecordings.findMany).toHaveBeenCalledWith({
      where: {
        id: {
          in: [
            "0190a000-0000-7000-8000-000000000001",
            "0190a000-0000-7000-8000-000000000002",
            "0190a000-0000-7000-8000-000000000003",
            "0190a000-0000-7000-8000-000000000004",
            "0190a000-0000-7000-8000-000000000005",
          ],
        },
        status: "TRANSFERRING",
      },
      select: { id: true, transferAttempts: true },
    });
    expect(deletedKeys()).toEqual([
      "recordings/0190a000-0000-7000-8000-000000000002/attempt-2.mp4",
      "recordings/0190a000-0000-7000-8000-000000000004/attempt-1.mp4",
    ]);
    expect(result).toMatchObject({
      orphanKeysListed: 8,
      orphansDeleted: 2,
      orphanPageRefused: null,
      success: true,
    });
  });

  it("keeps an old upload's object when its verify commits between the ownership reads", async () => {
    const uploadKey = "recordings/k/upload-s.mp4";
    listPage([
      obj(uploadKey, 60 * 60 * MIN),
      obj("recordings/n/attempt-1.mp4", OLD),
    ]);
    store.recordingPaths = ["recordings/n/attempt-1.mp4"];
    store.liveKeys = [uploadKey];
    // The host's verify commits the Recording and the upload's DONE together.
    store.afterRecordingLookup = () => {
      store.liveKeys = [];
      store.recordingPaths = [...store.recordingPaths, uploadKey];
    };

    const result = await expireRecordings();

    expect(r2.delete).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      orphansDeleted: 0,
      orphanPageRefused: null,
    });
  });

  it("counts only named keys on the page, so a TRANSFERRING row's off-page attempt names nothing", async () => {
    listPage([
      obj("recordings/c/attempt-2.mp4", OLD),
      obj("recordings/y/attempt-1.mp4", YOUNG),
    ]);
    store.transferring = [{ id: "c", transferAttempts: 3 }];

    const result = await expireRecordings();

    expect(r2.delete).not.toHaveBeenCalled();
    expect(result.orphanPageRefused).toMatch(/no row names any/);
  });

  it("refuses the page when no row names any of its keys, and reports it once", async () => {
    listPage([
      obj("recordings/x/attempt-1.mp4", OLD),
      obj("recordings/y/attempt-1.mp4", YOUNG),
    ]);

    const result = await expireRecordings();

    expect(r2.delete).not.toHaveBeenCalled();
    expect(result.orphanPageRefused).toMatch(/no row names any/);
    expect(result.success).toBe(false);
    expect(failureReports()).toHaveLength(1);
    expect(failureReports()[0][1].extra.orphanPageRefused).toBe(
      result.orphanPageRefused,
    );
  });

  it("refuses the page when more than half of its old keys would be deleted", async () => {
    listPage([
      obj("recordings/a/attempt-1.mp4", OLD),
      obj("recordings/x/attempt-1.mp4", OLD),
      obj("recordings/y/attempt-1.mp4", OLD),
      obj("recordings/n/attempt-1.mp4", YOUNG),
      obj("recordings/o/attempt-1.mp4", YOUNG),
      obj("recordings/p/attempt-1.mp4", YOUNG),
    ]);
    store.recordingPaths = [
      "recordings/a/attempt-1.mp4",
      "recordings/n/attempt-1.mp4",
      "recordings/o/attempt-1.mp4",
      "recordings/p/attempt-1.mp4",
    ];

    const result = await expireRecordings();

    expect(r2.delete).not.toHaveBeenCalled();
    expect(result.orphanPageRefused).toBe(
      "2 of the 3 old keys would be deleted",
    );
    expect(failureReports()).toHaveLength(1);
  });

  it("stops deleting when the run's budget runs out mid-page, and revisits the page next run", async () => {
    const cursor = "recordings/m/attempt-1.mp4";
    checkpoint.saved = JSON.stringify({
      due: null,
      lapsed: null,
      copies: null,
      orphans: cursor,
    });
    const named = Array.from({ length: 20 }, (_, i) =>
      obj(`recordings/n${i}/attempt-1.mp4`, OLD),
    );
    const orphans = Array.from({ length: 20 }, (_, i) =>
      obj(`recordings/o${i}/attempt-1.mp4`, OLD),
    );
    listPage([...named, ...orphans]);
    r2.page.truncated = true;
    store.recordingPaths = named.map((o) => o.key);
    vi.useFakeTimers({
      toNotFake: [
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
        "setImmediate",
        "clearImmediate",
        "nextTick",
        "queueMicrotask",
      ],
    });
    try {
      // The first chunk's deletes end past the run's ten-minute budget.
      r2.delete.mockImplementation(async () => {
        vi.setSystemTime(Date.now() + 11 * MIN);
        return { success: true };
      });

      const result = await expireRecordings();

      expect(r2.delete).toHaveBeenCalledTimes(10);
      expect(result.orphansDeleted).toBe(10);
      expect(JSON.parse(result.checkpoint ?? "{}").orphans).toBe(cursor);
    } finally {
      vi.useRealTimers();
    }
  });

  it("deletes nothing and keeps its checkpoint when the database lookup fails", async () => {
    checkpoint.saved = JSON.stringify({
      due: null,
      lapsed: null,
      copies: null,
      orphans: "recordings/m/attempt-1.mp4",
    });
    listPage([
      obj("recordings/a/attempt-1.mp4", OLD),
      obj("recordings/x/attempt-1.mp4", OLD),
    ]);
    r2.page.truncated = true;
    store.namedLookupError = new Error("connection reset");

    const result = await expireRecordings();

    expect(r2.list).toHaveBeenCalledWith(
      expect.objectContaining({ startAfter: "recordings/m/attempt-1.mp4" }),
    );
    expect(r2.delete).not.toHaveBeenCalled();
    expect(JSON.parse(result.checkpoint ?? "{}").orphans).toBe(
      "recordings/m/attempt-1.mp4",
    );
    expect(result.errors).toContain("bucket page: connection reset");
    expect(result.success).toBe(false);
  });

  it("resumes after the page's last key while the listing is truncated, and wraps once it is not", async () => {
    listPage([obj("recordings/a/attempt-1.mp4", OLD)]);
    store.recordingPaths = ["recordings/a/attempt-1.mp4"];
    r2.page.truncated = true;

    const first = await expireRecordings();
    expect(JSON.parse(first.checkpoint ?? "{}").orphans).toBe(
      "recordings/a/attempt-1.mp4",
    );

    r2.page.truncated = false;
    checkpoint.saved = first.checkpoint;
    const second = await expireRecordings();
    expect(JSON.parse(second.checkpoint ?? "{}").orphans).toBeNull();
  });

  it("reads a checkpoint saved before the bucket page existed", async () => {
    checkpoint.saved = JSON.stringify({
      due: null,
      lapsed: null,
      copies: null,
    });

    const result = await expireRecordings();

    expect(r2.list.mock.calls[0][0]).not.toHaveProperty("startAfter");
    expect(result.success).toBe(true);
    expect(JSON.parse(result.checkpoint ?? "{}").refusedOrphanPages).toEqual(
      [],
    );
  });
});

describe("refused bucket pages kept for staff review", () => {
  const OLD = 3 * DAY;
  const saved = (orphans: string | null, refusedOrphanPages?: string[]) => {
    checkpoint.saved = JSON.stringify({
      due: null,
      lapsed: null,
      copies: null,
      orphans,
      ...(refusedOrphanPages ? { refusedOrphanPages } : {}),
    });
  };
  const refusedPages = (result: { checkpoint: string | null }) =>
    JSON.parse(result.checkpoint ?? "{}").refusedOrphanPages as string[];
  const refusablePage = () =>
    listPage([
      obj("recordings/x/attempt-1.mp4", OLD),
      obj("recordings/y/attempt-1.mp4", OLD),
    ]);

  it("records a refused page by the cursor it was listed after, and the first page as an empty string", async () => {
    saved("recordings/m/attempt-1.mp4");
    refusablePage();
    const later = await expireRecordings();
    expect(later.orphanPageRefused).toMatch(/no row names any/);
    expect(refusedPages(later)).toEqual(["recordings/m/attempt-1.mp4"]);

    saved(null);
    const first = await expireRecordings();
    expect(refusedPages(first)).toEqual([""]);
  });

  it("does not duplicate a page refused again, and moves it to the newest place", async () => {
    saved("recordings/m/attempt-1.mp4", [
      "recordings/m/attempt-1.mp4",
      "recordings/q/attempt-1.mp4",
    ]);
    refusablePage();

    const result = await expireRecordings();

    expect(result.orphanPageRefused).not.toBeNull();
    expect(refusedPages(result)).toEqual([
      "recordings/q/attempt-1.mp4",
      "recordings/m/attempt-1.mp4",
    ]);
  });

  it("removes a page's cursor once a pass over it is not refused", async () => {
    saved("recordings/m/attempt-1.mp4", ["", "recordings/m/attempt-1.mp4"]);
    listPage([obj("recordings/a/attempt-1.mp4", OLD)]);
    store.recordingPaths = ["recordings/a/attempt-1.mp4"];

    const result = await expireRecordings();

    expect(result.orphanPageRefused).toBeNull();
    expect(refusedPages(result)).toEqual([""]);
  });

  it("removes a page's cursor once the page lists nothing", async () => {
    saved("recordings/m/attempt-1.mp4", ["recordings/m/attempt-1.mp4"]);
    listPage([]);

    const result = await expireRecordings();

    expect(refusedPages(result)).toEqual([]);
  });

  it("keeps a page's cursor when the database lookup fails", async () => {
    saved("recordings/m/attempt-1.mp4", ["recordings/m/attempt-1.mp4"]);
    refusablePage();
    store.namedLookupError = new Error("connection reset");

    const result = await expireRecordings();

    expect(refusedPages(result)).toEqual(["recordings/m/attempt-1.mp4"]);
  });

  it("keeps only the newest 20 cursors", async () => {
    const twenty = Array.from(
      { length: 20 },
      (_, i) => `recordings/c${i}/a.mp4`,
    );
    saved("recordings/new/attempt-1.mp4", twenty);
    refusablePage();

    const result = await expireRecordings();

    expect(refusedPages(result)).toEqual([
      ...twenty.slice(1),
      "recordings/new/attempt-1.mp4",
    ]);
  });
});

describe("bounded storage release", () => {
  afterEach(() => {
    vi.useRealTimers();
  });
  /** An R2 call that never answers; only its signal ends it. */
  const hang = (
    { signal }: { signal?: AbortSignal },
    message = "R2 DELETE timed out",
  ) =>
    new Promise<{ success: boolean; error?: string }>((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(new Error(message)), {
        once: true,
      });
    });
  /** Advances the fake clock in half-second steps until the run settles, for at most a minute. */
  async function runOnFakeClock() {
    const state = { settledAt: null as number | null };
    const run = expireRecordings().finally(() => {
      state.settledAt = Date.now();
    });
    for (let i = 0; i < 120 && state.settledAt === null; i++) {
      await vi.advanceTimersByTimeAsync(500);
    }
    return { settledAt: state.settledAt, run };
  }

  it("a delete that never answers is one failure line within the per-call cap, and the next upload is still released", async () => {
    vi.useFakeTimers();
    store.expired = [session("s1"), session("s2")];
    r2.delete.mockImplementation(async (o) =>
      o.key.includes("upload-s1") ? hang(o) : { success: true },
    );
    const t0 = Date.now();

    const { settledAt, run } = await runOnFakeClock();

    expect(settledAt).not.toBeNull();
    const result = await run;
    expect((settledAt ?? Infinity) - t0).toBeLessThanOrEqual(16_000);
    expect(deletedKeys()).toEqual([
      "recordings/r-s1/upload-s1.mp4",
      "recordings/r-s2/upload-s2.mp4",
    ]);
    expect(result.errors.filter((e) => e.startsWith("upload s1:"))).toEqual([
      "upload s1: R2 DELETE timed out",
    ]);
    expect(result).toMatchObject({ uploadsAborted: 2, failed: 1 });
  });

  it("a ListParts that never answers is inconclusive within the per-call cap, and the next expired upload is still reaped", async () => {
    vi.useFakeTimers();
    store.expired = [session("s1"), session("s2")];
    r2.listParts.mockImplementation(async (o) =>
      o.key.includes("upload-s1")
        ? hang(o, "R2 ListParts timed out").then(() => [])
        : listHeldParts(o),
    );
    const t0 = Date.now();

    const { settledAt, run } = await runOnFakeClock();

    expect(settledAt).not.toBeNull();
    const result = await run;
    expect((settledAt ?? Infinity) - t0).toBeLessThanOrEqual(16_000);
    expect(deletedKeys()).toEqual(["recordings/r-s2/upload-s2.mp4"]);
    expect(result.errors).toEqual(["upload s1: R2 ListParts timed out"]);
    expect(result).toMatchObject({ uploadsAborted: 1, failed: 1 });
  });

  it.each([
    [
      "listing",
      () => {
        r2.listParts
          .mockResolvedValueOnce([part])
          .mockImplementationOnce((o) =>
            hang(o, "R2 ListParts timed out").then(() => []),
          );
      },
      "upload s1: R2 ListParts timed out",
    ],
    [
      "HEAD",
      () => {
        r2.listParts.mockResolvedValueOnce([part]);
        r2.head.mockImplementationOnce((o) =>
          hang(o, "R2 HEAD timed out").then(() => null),
        );
      },
      "upload s1: R2 HEAD timed out",
    ],
  ])(
    "a %s after the abort that never answers is inconclusive within the per-call cap, and nothing is deleted",
    async (_label, arrange, line) => {
      vi.useFakeTimers();
      store.expired = [session("s1")];
      arrange();
      const t0 = Date.now();

      const { settledAt, run } = await runOnFakeClock();

      expect(settledAt).not.toBeNull();
      const result = await run;
      expect((settledAt ?? Infinity) - t0).toBeLessThanOrEqual(16_000);
      expect(r2.abort).toHaveBeenCalledTimes(1);
      expect(mockUploads.updateMany).not.toHaveBeenCalled();
      expect(r2.delete).not.toHaveBeenCalled();
      expect(result.errors).toEqual([line]);
      expect(result).toMatchObject({ uploadsAborted: 0, failed: 1 });
    },
  );

  it("caps a release at what is left of the run's budget, then starts no further upload", async () => {
    vi.useFakeTimers();
    store.expired = [session("s1"), session("s2")];
    const t0 = Date.now();
    // The retention arms spend all but two seconds of the run's budget.
    mockUploads.findMany.mockImplementationOnce(async () => {
      vi.setSystemTime(t0 + 10 * MIN - 2_000);
      return store.expired;
    });
    r2.delete.mockImplementation(async (o) =>
      o.key.includes("upload-s1") ? hang(o) : { success: true },
    );

    const { settledAt, run } = await runOnFakeClock();

    expect(settledAt).not.toBeNull();
    const result = await run;
    // Cut where the budget ends, not a full per-call cap later.
    expect((settledAt ?? Infinity) - (t0 + 10 * MIN)).toBeLessThanOrEqual(500);
    expect(deletedKeys()).toEqual(["recordings/r-s1/upload-s1.mp4"]);
    expect(result).toMatchObject({ uploadsAborted: 1, failed: 1 });
  });
});

describe("one run", () => {
  it("sends one Sentry event for several upload and bucket failures", async () => {
    store.expired = [session("s1"), session("s2")];
    store.unverified = [
      session("s3", {
        status: "ASSEMBLED",
        expiresAt: new Date(Date.now() + DAY),
      }),
    ];
    mockVerify.mockResolvedValue({ kind: "unavailable" });
    r2.abort.mockResolvedValue({ success: false, error: "HTTP 503" });
    listPage([
      obj("recordings/a/attempt-1.mp4", 3 * DAY),
      obj("recordings/b/attempt-1.mp4", 3 * DAY),
      obj("recordings/c/attempt-1.mp4", 3 * DAY),
    ]);
    store.recordingPaths = [
      "recordings/a/attempt-1.mp4",
      "recordings/b/attempt-1.mp4",
    ];
    r2.delete.mockImplementation(async ({ key }) =>
      key.startsWith("recordings/c/")
        ? { success: false, error: "HTTP 500" }
        : { success: true },
    );

    const result = await expireRecordings();

    expect(result.failed).toBe(4);
    expect(reportSentryMessage).toHaveBeenCalledTimes(1);
    expect(failureReports()[0][0]).toBe(
      "expire-recordings left 4 upload or bucket object(s) unfinished",
    );
  });

  it("starts no storage work once the run is out of time", async () => {
    store.expired = [session("s1")];
    listPage([obj("recordings/x/attempt-1.mp4", 3 * DAY)]);
    const t0 = Date.now();
    // The run reads its deadline first; every later clock read is past it.
    const clock = vi
      .spyOn(Date, "now")
      .mockImplementationOnce(() => t0)
      .mockImplementation(() => t0 + 11 * MIN);

    await expireRecordings();

    clock.mockRestore();
    expect(mockUploads.updateMany).not.toHaveBeenCalled();
    expect(r2.list).not.toHaveBeenCalled();
  });

  it("skips the storage arms without R2 and still runs retention", async () => {
    for (const name of Object.keys(R2_ENV)) delete process.env[name];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const result = await expireRecordings();

    expect(result.storageSkipped).toBe("R2 recordings bucket not configured");
    expect(result.success).toBe(true);
    expect(mockUploads.findMany).not.toHaveBeenCalled();
    expect(r2.list).not.toHaveBeenCalled();
    expect(mockRecordings.findMany).toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("cron.config-skip"),
    );
    warn.mockRestore();
  });

  it("is never idle on the ticker: the bucket page is vendor state no probe can see", () => {
    expect(CLEANUP_JOB_BUILDERS["expire-recordings"].idle).toEqual({
      alwaysRun: expect.stringContaining("recordings bucket"),
    });
  });
});
