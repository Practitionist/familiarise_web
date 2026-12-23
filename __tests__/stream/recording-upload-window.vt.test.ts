/**
 * @vitest-environment node
 */

/** How long an upload session lives across nightly expire-recordings runs, on a fake clock and an in-memory table. */

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
type Row = Record<string, unknown> & { id: string; updatedAt: Date };
type Where = Record<string, unknown>;

const table: { rows: Row[] } = vi.hoisted(() => ({ rows: [] }));

const compare = (value: unknown, op: string, operand: unknown): boolean => {
  const a = value instanceof Date ? value.getTime() : value;
  const b = operand instanceof Date ? operand.getTime() : operand;
  switch (op) {
    case "in":
      return (operand as unknown[]).includes(value);
    case "notIn":
      return !(operand as unknown[]).includes(value);
    case "lt":
      return (a as number) < (b as number);
    case "lte":
      return (a as number) <= (b as number);
    case "gt":
      return (a as number) > (b as number);
    case "gte":
      return (a as number) >= (b as number);
    default:
      throw new Error(`unsupported operator ${op}`);
  }
};

function matches(row: Row, where: Where): boolean {
  return Object.entries(where).every(([field, cond]) => {
    if (field === "OR") return (cond as Where[]).some((w) => matches(row, w));
    if (field === "AND") return (cond as Where[]).every((w) => matches(row, w));
    if (cond === null || typeof cond !== "object" || cond instanceof Date) {
      return row[field] === cond;
    }
    return Object.entries(cond).every(([op, operand]) =>
      compare(row[field], op, operand),
    );
  });
}

const mockUploads = vi.hoisted(() => ({
  findMany: vi.fn(async ({ where, take }: { where: Where; take?: number }) =>
    table.rows
      .filter((r) => matches(r, where))
      .sort(
        (a, b) =>
          a.updatedAt.getTime() - b.updatedAt.getTime() ||
          a.id.localeCompare(b.id),
      )
      .slice(0, take)
      .map((r) => ({ ...r })),
  ),
  updateMany: vi.fn(
    async ({
      where,
      data,
    }: {
      where: Where;
      data: Record<string, unknown>;
    }) => {
      const hit = table.rows.filter((r) => matches(r, where));
      for (const r of hit) Object.assign(r, data, { updatedAt: new Date() });
      return { count: hit.length };
    },
  ),
  deleteMany: vi.fn(async ({ where }: { where: Where }) => {
    const before = table.rows.length;
    table.rows = table.rows.filter((r) => !matches(r, where));
    return { count: before - table.rows.length };
  }),
}));
vi.mock("@/lib/prisma", () => {
  const client = {
    organization: { findMany: async () => [] },
    recording: {
      findMany: async () => [],
      updateMany: async () => ({ count: 0 }),
    },
    multipartUpload: {
      findMany: (a: never) => mockUploads.findMany(a),
      updateMany: (a: never) => mockUploads.updateMany(a),
      deleteMany: (a: never) => mockUploads.deleteMany(a),
    },
    $transaction: async (fn: (tx: unknown) => unknown) => {
      mockTxDepth.value++;
      try {
        return await fn(client);
      } finally {
        mockTxDepth.value--;
      }
    },
  };
  return { __esModule: true, default: client };
});
/** How many transactions are open, so a notice can prove it was staged inside one. */
const mockTxDepth = vi.hoisted(() => ({ value: 0 }));
/** Each uploader notice staged: the upload's id and whether a transaction was open. */
const mockClosedNotices: Array<{ id: string; inTx: boolean }> = vi.hoisted(
  () => [],
);
vi.mock("@/lib/storage/upload-closed-notice", () => ({
  stageRecordingUploadClosedNotice: async (_tx: unknown, s: { id: string }) => {
    mockClosedNotices.push({ id: s.id, inTx: mockTxDepth.value > 0 });
  },
}));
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
/** The route's verify, reduced to its CAS ASSEMBLED → DONE. */
const mockVerify = vi.hoisted(() =>
  vi.fn(async (session: { id: string }) => {
    const row = table.rows.find(
      (r) => r.id === session.id && r.status === "ASSEMBLED",
    );
    if (!row) return { kind: "closed" };
    Object.assign(row, { status: "DONE", updatedAt: new Date() });
    return { kind: "done", recordingId: `r-${session.id}` };
  }),
);
vi.mock("@/lib/stream/recording-upload", () => ({
  verifyRecordingUpload: (s: { id: string }) => mockVerify(s),
}));
/** Keys of OPEN uploads R2 completed before the session's CAS ran; every other upload R2 lists until it is aborted. */
const completedInR2 = vi.hoisted(() => new Set<string>());
const abortedInR2 = vi.hoisted(() => new Set<string>());
/** Keys whose ListParts R2 answers with an error, so their read-back stays inconclusive. */
const failingInR2 = vi.hoisted(() => new Set<string>());
const r2 = vi.hoisted(() => ({
  abort: vi.fn(async (o: { key: string }) => {
    abortedInR2.add(o.key);
    return { success: true };
  }),
  delete: vi.fn(async function (_o: { key: string }) {
    return { success: true };
  }),
}));
vi.mock("@/lib/storage/r2-client", async () => ({
  ...(await vi.importActual<typeof import("@/lib/storage/r2-client")>(
    "@/lib/storage/r2-client",
  )),
  listR2MultipartParts: async (o: { key: string }) => {
    if (failingInR2.has(o.key)) throw new Error("R2 ListParts failed (503)");
    if (!completedInR2.has(o.key) && !abortedInR2.has(o.key)) return [];
    const { R2NoSuchUploadError } = await vi.importActual<
      typeof import("@/lib/storage/r2-client")
    >("@/lib/storage/r2-client");
    throw new R2NoSuchUploadError(o.key);
  },
  headR2Object: async (o: { key: string }) =>
    completedInR2.has(o.key) ? { contentLength: 100 } : null,
  abortR2MultipartUpload: (o: { key: string }) => r2.abort(o),
  deleteR2Object: (o: { key: string }) => r2.delete(o),
  listR2Keys: async () => ({ keys: [], truncated: false, objects: [] }),
}));

import { expireRecordings } from "@/lib/stream/recording-retention";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const R2_ENV = {
  R2_S3_ENDPOINT: "https://r2.example.test",
  R2_BUCKET: "recordings",
  R2_ACCESS_KEY_ID: "id",
  R2_SECRET_ACCESS_KEY: "secret",
};

const at = (iso: string) => vi.setSystemTime(new Date(iso));

/** A session the host opened now, with the 24-hour session TTL. */
function open(id: string): Row {
  const now = new Date();
  const row: Row = {
    id,
    purpose: "SESSION_RECORDING",
    status: "OPEN",
    storageKey: `recordings/r-${id}/upload-${id}.mp4`,
    r2UploadId: `u-${id}`,
    sizeBytes: 100,
    partSizeBytes: 16 * 1024 * 1024,
    originalName: "s.mp4",
    occurrenceId: `occ-${id}`,
    recordingId: `r-${id}`,
    uploadedById: "host-1",
    rejectReason: null,
    contentFingerprint: null,
    expiresAt: new Date(now.getTime() + DAY),
    createdAt: now,
    updatedAt: now,
  };
  table.rows.push(row);
  return row;
}

/** The complete route's CAS OPEN → ASSEMBLED, now; the browser then goes away. */
function assemble(row: Row) {
  Object.assign(row, { status: "ASSEMBLED", updatedAt: new Date() });
}

const statusOf = (id: string) => table.rows.find((r) => r.id === id)?.status;

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  Object.assign(process.env, R2_ENV);
  table.rows = [];
  mockClosedNotices.length = 0;
  completedInR2.clear();
  abortedInR2.clear();
  failingInR2.clear();
});
afterEach(() => {
  vi.useRealTimers();
});
afterAll(() => {
  for (const name of Object.keys(R2_ENV)) delete process.env[name];
});

describe("an assembled upload's own window", () => {
  it("opened 23:00 and assembled 01:55: the 02:00 run leaves it, and the next night's run verifies it", async () => {
    at("2026-12-01T23:00:00Z");
    const row = open("s1");
    at("2026-12-02T01:55:00Z");
    assemble(row);

    at("2026-12-02T02:00:00Z");
    const first = await expireRecordings();
    expect(statusOf("s1")).toBe("ASSEMBLED");
    expect(first).toMatchObject({ uploadsVerified: 0, uploadsAborted: 0 });

    // Past the session's 24 hours, inside the assembled window.
    at("2026-12-03T00:05:00Z");
    const second = await expireRecordings();
    expect(statusOf("s1")).toBe("DONE");
    expect(second).toMatchObject({ uploadsVerified: 1, uploadsAborted: 0 });
    expect(r2.delete).not.toHaveBeenCalled();
  });

  it("a row the run's row limit left out is verified by a later run, after its session TTL", async () => {
    at("2026-12-01T23:00:00Z");
    const rows = Array.from({ length: 11 }, (_, i) =>
      open(`s${String(i).padStart(2, "0")}`),
    );
    at("2026-12-02T01:00:00Z");
    rows.forEach(assemble);

    at("2026-12-02T02:05:00Z");
    const first = await expireRecordings();
    expect(first.uploadsVerified).toBe(10);
    expect(statusOf("s10")).toBe("ASSEMBLED");

    at("2026-12-03T00:05:00Z");
    const second = await expireRecordings();
    expect(second).toMatchObject({ uploadsVerified: 1, uploadsAborted: 0 });
    expect(statusOf("s10")).toBe("DONE");
  });

  it("aborts an ASSEMBLED row assembled more than 3 days ago and releases its storage", async () => {
    at("2026-12-01T23:00:00Z");
    const row = open("s1");
    assemble(row);

    at("2026-12-04T23:01:00Z");
    const result = await expireRecordings();

    expect(statusOf("s1")).toBe("ABORTED");
    expect(mockVerify).not.toHaveBeenCalled();
    expect(r2.abort).toHaveBeenCalledWith(
      expect.objectContaining({ key: "recordings/r-s1/upload-s1.mp4" }),
    );
    expect(r2.delete).toHaveBeenCalledWith(
      expect.objectContaining({ key: "recordings/r-s1/upload-s1.mp4" }),
    );
    expect(result.uploadsAborted).toBe(1);
  });

  it("still aborts an OPEN row past its 24-hour TTL", async () => {
    at("2026-12-01T23:00:00Z");
    open("s1");

    at("2026-12-02T23:00:00Z");
    const result = await expireRecordings();

    expect(statusOf("s1")).toBe("ABORTED");
    expect(r2.delete).toHaveBeenCalledWith(
      expect.objectContaining({ key: "recordings/r-s1/upload-s1.mp4" }),
    );
    expect(result.uploadsAborted).toBe(1);
  });

  it("an OPEN row R2 completed before the invocation stopped: the expiry run promotes it, the next run verifies it, and nothing is deleted", async () => {
    at("2026-12-01T23:00:00Z");
    open("s1");
    completedInR2.add("recordings/r-s1/upload-s1.mp4");

    at("2026-12-02T23:01:00Z");
    const first = await expireRecordings();
    expect(statusOf("s1")).toBe("ASSEMBLED");
    // Promoted this run, so the 10-minute rule leaves its verify to the next one.
    expect(mockVerify).not.toHaveBeenCalled();
    expect(first).toMatchObject({ uploadsAborted: 0, failed: 0 });

    at("2026-12-03T23:01:00Z");
    const second = await expireRecordings();
    expect(statusOf("s1")).toBe("DONE");
    expect(second).toMatchObject({ uploadsVerified: 1, uploadsAborted: 0 });
    expect(r2.abort).not.toHaveBeenCalled();
    expect(r2.delete).not.toHaveBeenCalled();
  });

  it("leaves an OPEN row inside its TTL alone", async () => {
    at("2026-12-01T23:00:00Z");
    open("s1");

    at("2026-12-02T22:59:00Z");
    await expireRecordings();

    expect(statusOf("s1")).toBe("OPEN");
    expect(r2.delete).not.toHaveBeenCalled();
  });

  it("a release R2 refused is retried only once the row is a day old, and the row goes after R2 confirms", async () => {
    at("2026-12-01T23:00:00Z");
    open("s1");
    r2.delete.mockResolvedValueOnce({ success: false });

    at("2026-12-02T23:01:00Z");
    const first = await expireRecordings();
    expect(statusOf("s1")).toBe("ABORTED");
    expect(first).toMatchObject({ uploadsAborted: 1, failed: 1 });
    expect(r2.delete).toHaveBeenCalledTimes(1);

    // Inside the day a resuming browser may still read the row: no release, no delete.
    at("2026-12-03T22:59:00Z");
    const early = await expireRecordings();
    expect(r2.delete).toHaveBeenCalledTimes(1);
    expect(statusOf("s1")).toBe("ABORTED");
    expect(early.uploadRowsDeleted).toBe(0);

    at("2026-12-03T23:02:00Z");
    const retried = await expireRecordings();
    expect(r2.delete).toHaveBeenCalledTimes(2);
    expect(r2.delete.mock.invocationCallOrder[1]).toBeLessThan(
      mockUploads.deleteMany.mock.invocationCallOrder.at(-1) ?? 0,
    );
    expect(statusOf("s1")).toBeUndefined();
    expect(retried).toMatchObject({ uploadRowsDeleted: 1, failed: 0 });
  });

  it("a full page of expired uploads R2 cannot settle does not keep the run from the uploads behind it", async () => {
    at("2026-12-01T23:00:00Z");
    const stuck = Array.from({ length: 10 }, (_, i) => open(`f${i}`));
    for (const row of stuck) failingInR2.add(String(row.storageKey));
    at("2026-12-01T23:30:00Z");
    open("late");

    at("2026-12-02T23:31:00Z");
    const result = await expireRecordings();

    expect(statusOf("late")).toBe("ABORTED");
    expect(stuck.map((r) => statusOf(r.id))).toEqual(
      Array.from({ length: 10 }, () => "OPEN"),
    );
    expect(result).toMatchObject({ uploadsAborted: 1, failed: 10 });
  });

  it("tells each reaped upload's uploader once, inside its closing transaction, across the pages and runs that pass it", async () => {
    at("2026-12-01T23:00:00Z");
    const stuck = Array.from({ length: 10 }, (_, i) => open(`f${i}`));
    for (const row of stuck) failingInR2.add(String(row.storageKey));
    at("2026-12-01T23:30:00Z");
    open("late");

    at("2026-12-02T23:31:00Z");
    await expireRecordings();
    expect(mockClosedNotices).toEqual([{ id: "late", inTx: true }]);

    failingInR2.clear();
    at("2026-12-03T23:31:00Z");
    await expireRecordings();
    at("2026-12-04T23:31:00Z");
    await expireRecordings();

    expect(mockClosedNotices.map((n) => n.id).sort()).toEqual(
      ["late", ...stuck.map((r) => r.id)].sort(),
    );
    expect(mockClosedNotices.every((n) => n.inTx)).toBe(true);
  });

  it("leaves an ASSEMBLED row past its window that the reap's limit left out for a later reap, never verifying it", async () => {
    at("2026-12-01T23:00:00Z");
    const rows = Array.from({ length: 11 }, (_, i) =>
      open(`s${String(i).padStart(2, "0")}`),
    );
    rows.forEach(assemble);

    at("2026-12-04T23:01:00Z");
    const result = await expireRecordings();

    expect(result.uploadsAborted).toBe(10);
    expect(statusOf("s10")).toBe("ASSEMBLED");
    expect(mockVerify).not.toHaveBeenCalled();
  });

  it("assembled uploads the verify cannot read do not hold back the ones behind them", async () => {
    at("2026-12-01T23:00:00Z");
    const unreadable = Array.from({ length: 10 }, (_, i) => open(`bad${i}`));
    unreadable.forEach(assemble);
    at("2026-12-01T23:30:00Z");
    assemble(open("good"));
    const verify = mockVerify.getMockImplementation()!;
    mockVerify.mockImplementation(async (session: { id: string }) =>
      session.id.startsWith("bad") ? { kind: "unavailable" } : verify(session),
    );

    try {
      at("2026-12-02T00:05:00Z");
      const result = await expireRecordings();

      expect(statusOf("good")).toBe("DONE");
      expect(result).toMatchObject({ uploadsVerified: 1, failed: 10 });
      expect(unreadable.map((r) => statusOf(r.id))).toEqual(
        Array.from({ length: 10 }, () => "ASSEMBLED"),
      );
    } finally {
      mockVerify.mockImplementation(verify);
    }
  });
});
