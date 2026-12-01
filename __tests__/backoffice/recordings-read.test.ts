/** @jest-environment node */

// The back-office Recordings loaders: URL filters map to the `where`, "needs
// attention" is exactly its three cases, pages are bounded, live uploads list
// oldest first apart from settled ones, and no object key, path or link
// reaches the output.

const mockRecordingFindMany = jest.fn();
const mockRecordingCount = jest.fn();
const mockUploadFindMany = jest.fn();
const mockUploadCount = jest.fn();
jest.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    recording: {
      findMany: (...args: unknown[]) => mockRecordingFindMany(...args),
      count: (...args: unknown[]) => mockRecordingCount(...args),
    },
    multipartUpload: {
      findMany: (...args: unknown[]) => mockUploadFindMany(...args),
      count: (...args: unknown[]) => mockUploadCount(...args),
    },
  },
}));
const mockLabels = jest.fn();
jest.mock("@/lib/stream/recording-retention", () => ({
  recordingRetentionLabels: (...args: unknown[]) => mockLabels(...args),
}));
// The cap alone; the copy job's storage and Stream clients are never loaded.
jest.mock("@/lib/stream/recording-transfer-service", () => ({
  MAX_TRANSFER_ATTEMPTS: 12,
}));

import type { RecordingStatus } from "@prisma/client";

import {
  COPY_EXPIRY_WARNING_MS,
  NEAR_ATTEMPT_CAP,
  RECORDINGS_PAGE_SIZE,
  UPLOAD_SESSIONS_PAGE_SIZE,
  needsAttentionWhere,
  readRecordings,
  readUploadSessions,
  recordingAttention,
  recordingFiltersSchema,
  recordingsWhere,
  redactLocations,
  uploadListParamsSchema,
} from "@/lib/backoffice/recordings-read";

const NOW = new Date("2026-11-29T06:00:00Z");
const DAY = 24 * 60 * 60 * 1000;
const at = (days: number) => new Date(NOW.getTime() + days * DAY);

const person = { id: "u-host", name: "Ravi", email: "ravi@example.com" };
const booking = {
  id: "appt-1",
  appointmentType: "CONSULTATION",
  consultation: {
    consultationPlan: {
      title: "Career review",
      consultantProfile: { user: person },
    },
  },
  subscription: null,
  webinar: null,
  class: null,
  trial: null,
};
const dbRow = (over: Record<string, unknown>) => ({
  id: "rec-1",
  status: "READY",
  storageType: "STREAM_S3",
  origin: "STREAM",
  fileSize: 1_500_000,
  durationInMinutes: 58,
  recordedAt: at(-2),
  transferAttempts: 0,
  lastTransferError: null,
  streamUrlExpiresAt: at(12),
  transferredAt: null,
  removedAt: null,
  removalReason: null,
  organizationId: null,
  organization: null,
  meeting: {
    organizationId: null,
    occurrence: { startsAt: at(-2), appointment: booking },
  },
  ...over,
});

describe("recordingFiltersSchema", () => {
  it("reads each known filter and drops an unknown value instead of failing", () => {
    expect(
      recordingFiltersSchema.parse({
        status: "FAILED",
        storage: "PLATFORM",
        origin: "UPLOAD",
        attention: "1",
      }),
    ).toEqual({
      status: "FAILED",
      storage: "PLATFORM",
      origin: "UPLOAD",
      attention: true,
    });
    expect(
      recordingFiltersSchema.parse({
        status: "all",
        storage: ["PLATFORM", "STREAM_S3"],
        origin: "nope",
        attention: "yes",
      }),
    ).toEqual({
      status: undefined,
      storage: "PLATFORM",
      origin: undefined,
      attention: false,
    });
  });
});

describe("recordingsWhere", () => {
  it("is empty with no filter and ANDs each filter it is given", () => {
    const none = recordingFiltersSchema.parse({});
    expect(recordingsWhere(none, NOW)).toEqual({});
    expect(
      recordingsWhere(
        {
          status: "READY",
          storage: "STREAM_S3",
          origin: "UPLOAD",
          attention: true,
        },
        NOW,
      ),
    ).toEqual({
      AND: [
        { status: "READY" },
        { storageType: "STREAM_S3" },
        { origin: "UPLOAD" },
        needsAttentionWhere(NOW),
      ],
    });
  });

  it("defines needs attention as failed, a Stream copy lapsing within 3 days, or a copy near the cap", () => {
    expect(COPY_EXPIRY_WARNING_MS).toBe(3 * DAY);
    expect(NEAR_ATTEMPT_CAP).toBe(10);
    expect(needsAttentionWhere(NOW)).toEqual({
      OR: [
        { status: "FAILED" },
        {
          status: { in: ["READY", "TRANSFERRING"] },
          streamUrlExpiresAt: { lte: at(3) },
        },
        {
          status: { in: ["READY", "TRANSFERRING"] },
          transferAttempts: { gte: 10 },
        },
      ],
    });
  });
});

describe("recordingAttention", () => {
  const row = (
    status: RecordingStatus,
    expiresInDays: number | null,
    attempts = 0,
  ) => ({
    status,
    streamUrlExpiresAt: expiresInDays === null ? null : at(expiresInDays),
    transferAttempts: attempts,
  });

  it.each([
    ["FAILED", row("FAILED", null), "FAILED"],
    ["READY, copy lapses in 2 days", row("READY", 2), "COPY_EXPIRING"],
    ["copying, copy lapses in 3 days", row("TRANSFERRING", 3), "COPY_EXPIRING"],
    ["READY, copy already lapsed", row("READY", -1), "COPY_EXPIRING"],
    ["READY, 10 attempts", row("READY", 10, 10), "NEAR_ATTEMPT_CAP"],
    ["READY, 12 attempts", row("READY", 10, 12), "NEAR_ATTEMPT_CAP"],
    ["READY, 9 attempts, 10 days left", row("READY", 10, 9), null],
    [
      "copied, even with attempts and a near date",
      row("AVAILABLE", 1, 11),
      null,
    ],
    ["removed", row("EXPIRED", -1, 12), null],
    ["still processing", row("PROCESSING", null), null],
    ["recording", row("RECORDING", null), null],
  ])("%s", (_name, input, expected) => {
    expect(recordingAttention(input, NOW)).toBe(expected);
  });
});

describe("readRecordings", () => {
  beforeEach(() => {
    mockLabels.mockResolvedValue(
      new Map([["rec-1", { kind: "DATE", until: at(88) }]]),
    );
  });

  it("reads one bounded page in a stable order with metadata columns only", async () => {
    mockRecordingCount.mockResolvedValue(130);
    mockRecordingFindMany.mockResolvedValue([dbRow({})]);
    const filters = recordingFiltersSchema.parse({ attention: "1" });
    const { total, page } = await readRecordings({ filters, page: 3 }, NOW);

    expect(total).toBe(130);
    expect(page).toBe(3);
    const args = mockRecordingFindMany.mock.calls[0][0];
    expect(args).toMatchObject({
      where: recordingsWhere(filters, NOW),
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: 2 * RECORDINGS_PAGE_SIZE,
      take: RECORDINGS_PAGE_SIZE,
      relationLoadStrategy: "join",
    });
    expect(RECORDINGS_PAGE_SIZE).toBeLessThanOrEqual(100);
    expect(mockRecordingCount).toHaveBeenCalledWith({
      where: recordingsWhere(filters, NOW),
    });
    for (const column of [
      "storagePath",
      "recordingUrl",
      "thumbnailUrl",
      "previewClipUrl",
      "previewClipStoragePath",
    ]) {
      expect(args.select).not.toHaveProperty(column);
    }
  });

  it("maps each row for the table and asks for retention labels of live rows only", async () => {
    mockRecordingCount.mockResolvedValue(2);
    mockRecordingFindMany.mockResolvedValue([
      dbRow({ status: "FAILED", transferAttempts: 4 }),
      dbRow({
        id: "rec-2",
        status: "EXPIRED",
        storageType: "PLATFORM",
        streamUrlExpiresAt: at(-30),
        removedAt: at(-1),
        removalReason: "RETENTION",
      }),
    ]);
    const { rows } = await readRecordings(
      { filters: recordingFiltersSchema.parse({}), page: 1 },
      NOW,
    );

    expect(mockLabels).toHaveBeenCalledWith(["rec-1"], NOW);
    expect(rows[0]).toEqual({
      id: "rec-1",
      session: { id: "appt-1", type: "CONSULTATION", title: "Career review" },
      sessionAt: at(-2),
      host: person,
      organizationId: null,
      organizationName: null,
      status: "FAILED",
      storageType: "STREAM_S3",
      origin: "STREAM",
      sizeBytes: 1_500_000,
      durationMinutes: 58,
      transferAttempts: 4,
      lastTransferError: null,
      streamCopyExpiresAt: at(12),
      keptUntil: { kind: "DATE", until: at(88).toISOString() },
      removedAt: null,
      removalReason: null,
      attention: "FAILED",
    });
    // Copied to our bucket: no Stream expiry to show.
    expect(rows[1]).toMatchObject({
      streamCopyExpiresAt: null,
      keptUntil: null,
      removalReason: "RETENTION",
      attention: null,
    });
  });

  it("names the host of a group session and of a trial from the plan behind it", async () => {
    mockRecordingCount.mockResolvedValue(2);
    const webinar = {
      ...booking,
      appointmentType: "WEBINAR",
      consultation: null,
      webinar: {
        webinarPlan: {
          title: "Systems",
          consultantProfile: { user: { id: "u-w", name: "W", email: null } },
        },
      },
    };
    const trial = {
      ...booking,
      appointmentType: "TRIAL",
      consultation: null,
      trial: {
        subscriptionPlan: { title: "Coaching" },
        consultantProfile: { user: { id: "u-t", name: "T", email: null } },
      },
    };
    mockRecordingFindMany.mockResolvedValue([
      dbRow({
        meeting: {
          organizationId: null,
          occurrence: { startsAt: at(-1), appointment: webinar },
        },
      }),
      dbRow({
        id: "rec-3",
        meeting: {
          organizationId: null,
          occurrence: { startsAt: at(-1), appointment: trial },
        },
      }),
    ]);
    const { rows } = await readRecordings(
      { filters: recordingFiltersSchema.parse({}), page: 1 },
      NOW,
    );
    expect(rows.map((r) => [r.session?.title, r.host?.id])).toEqual([
      ["Systems", "u-w"],
      ["Coaching", "u-t"],
    ]);
  });

  it("names each row's organisation from the recording, else from its session", async () => {
    mockRecordingCount.mockResolvedValue(3);
    mockRecordingFindMany.mockResolvedValue([
      dbRow({ organizationId: "org-a", organization: { name: "Acme" } }),
      dbRow({
        id: "rec-2",
        meeting: {
          organizationId: "org-b",
          occurrence: { startsAt: at(-2), appointment: booking },
        },
      }),
      dbRow({ id: "rec-3" }),
    ]);
    const { rows } = await readRecordings(
      { filters: recordingFiltersSchema.parse({}), page: 1 },
      NOW,
    );
    expect(mockRecordingFindMany.mock.calls[0][0].select).toMatchObject({
      organizationId: true,
      meeting: { select: { organizationId: true } },
    });
    expect(rows.map((r) => [r.organizationId, r.organizationName])).toEqual([
      ["org-a", "Acme"],
      ["org-b", null],
      [null, null],
    ]);
  });

  it("carries no object key, path or link, even when the stored copy error names one", async () => {
    mockRecordingCount.mockResolvedValue(1);
    mockRecordingFindMany.mockResolvedValue([
      dbRow({
        status: "READY",
        transferAttempts: 11,
        lastTransferError:
          "GET https://ohio.stream-io-cdn.com/1129/rec_abc.mp4?X-Amz-Signature=sig failed; PutObject recordings/rec-1/attempt-11.mp4 NoSuchUpload",
      }),
    ]);
    const { rows } = await readRecordings(
      { filters: recordingFiltersSchema.parse({}), page: 1 },
      NOW,
    );
    const text = JSON.stringify(rows);
    expect(text).not.toMatch(/https?:/);
    expect(text).not.toContain("recordings/");
    expect(text).not.toContain(".mp4");
    expect(text).not.toContain("X-Amz");
    expect(rows[0].lastTransferError).toBe(
      "GET [link] failed; PutObject [path] NoSuchUpload",
    );
    expect(rows[0].attention).toBe("NEAR_ATTEMPT_CAP");
  });
});

describe("redactLocations", () => {
  it("keeps plain words and numbers and cuts links and slash paths", () => {
    expect(redactLocations("Stream returned 403 after 5 tries")).toBe(
      "Stream returned 403 after 5 tries",
    );
    expect(redactLocations("s3://bucket/key failed")).toBe("[link] failed");
    expect(redactLocations("key products/p1/l1/a1.pdf gone")).toBe(
      "key [path] gone",
    );
  });
});

// A stand-in for the table that applies the `where`, order and page it is given.
type UploadRow = Record<string, unknown> & { id: string };
let uploadTable: UploadRow[] = [];
type Cond = { in?: unknown[]; notIn?: unknown[]; gte?: Date };
const matches = (row: UploadRow, where: Record<string, unknown>): boolean =>
  Object.entries(where).every(([key, cond]) => {
    if (key === "AND") {
      return (cond as Record<string, unknown>[]).every((w) => matches(row, w));
    }
    const value = row[key];
    if (cond && typeof cond === "object" && !(cond instanceof Date)) {
      const { in: inList, notIn, gte, ...rest } = cond as Cond;
      if (Object.keys(rest).length > 0) throw new Error(`fake: ${key}`);
      if (inList && !inList.includes(value)) return false;
      if (notIn?.includes(value)) return false;
      if (gte && !((value as Date).getTime() >= gte.getTime())) return false;
      return true;
    }
    return value === cond;
  });
type Args = {
  where: Record<string, unknown>;
  orderBy: Record<string, "asc" | "desc">[];
  skip?: number;
  take?: number;
  select: Record<string, unknown>;
};
const compare =
  (orderBy: Args["orderBy"]) =>
  (a: UploadRow, b: UploadRow): number => {
    for (const term of orderBy) {
      const [key, dir] = Object.entries(term)[0];
      const x = a[key] instanceof Date ? (a[key] as Date).getTime() : a[key];
      const y = b[key] instanceof Date ? (b[key] as Date).getTime() : b[key];
      if (x === y) continue;
      const lower = (x as number | string) < (y as number | string);
      return (lower ? -1 : 1) * (dir === "asc" ? 1 : -1);
    }
    return 0;
  };
function fakeUploads() {
  mockUploadCount.mockImplementation(
    async ({ where }: Pick<Args, "where">) =>
      uploadTable.filter((r) => matches(r, where)).length,
  );
  mockUploadFindMany.mockImplementation(async (args: Args) =>
    uploadTable
      .filter((r) => matches(r, args.where))
      .sort(compare(args.orderBy))
      .slice(args.skip ?? 0, (args.skip ?? 0) + (args.take ?? Infinity))
      .map((r) =>
        Object.fromEntries(Object.keys(args.select).map((k) => [k, r[k]])),
      ),
  );
}
let seq = 0;
const uploadRow = (over: Partial<UploadRow> = {}): UploadRow => {
  seq += 1;
  return {
    id: `up-${String(seq).padStart(3, "0")}`,
    purpose: "SESSION_RECORDING",
    status: "OPEN",
    storageKey: `uploads/rec-${seq}/file.mp4`,
    r2UploadId: `r2-${seq}`,
    sizeBytes: 900_000_000,
    originalName: `session-${seq}.mp4`,
    rejectReason: null,
    expiresAt: at(1),
    createdAt: at(-1),
    updatedAt: at(-1),
    uploadedBy: person,
    occurrence: null,
    productAsset: null,
    ...over,
  };
};
const params = (sp: Record<string, string> = {}) =>
  uploadListParamsSchema.parse(sp);

describe("uploadListParamsSchema", () => {
  it("reads the purpose and both page numbers, dropping a bad value instead of failing", () => {
    expect(
      params({ purpose: "PRODUCT_ASSET", livePage: "3", settledPage: "2" }),
    ).toEqual({ purpose: "PRODUCT_ASSET", livePage: 3, settledPage: 2 });
    expect(
      uploadListParamsSchema.parse({
        purpose: "all",
        livePage: "-1",
        settledPage: ["4", "5"],
      }),
    ).toEqual({ purpose: undefined, livePage: 1, settledPage: 4 });
  });
});

describe("readUploadSessions", () => {
  beforeEach(() => {
    uploadTable = [];
    seq = 0;
    fakeUploads();
  });

  it("puts an old live upload on the first page of the live list, however many newer sessions there are", async () => {
    const old = uploadRow({
      status: "ASSEMBLED",
      createdAt: at(-20),
      updatedAt: at(-20),
    });
    uploadTable.push(old);
    for (let i = 0; i < 30; i += 1) {
      uploadTable.push(uploadRow({ createdAt: at(-1 + i / 1000) }));
      uploadTable.push(
        uploadRow({ status: "DONE", createdAt: at(-1 + i / 1000) }),
      );
    }
    const { live, settled } = await readUploadSessions(params(), NOW);
    expect(live.page).toBe(1);
    expect(live.total).toBe(31);
    expect(live.rows[0].id).toBe(old.id);
    expect(
      live.rows.every((r) => ["OPEN", "ASSEMBLED"].includes(r.status)),
    ).toBe(true);
    expect(settled.total).toBe(30);
    expect(settled.rows.every((r) => r.status === "DONE")).toBe(true);
  });

  it("pages the settled list newest first, and leaves out sessions settled more than 7 days ago", async () => {
    for (let i = 0; i < UPLOAD_SESSIONS_PAGE_SIZE + 5; i += 1) {
      uploadTable.push(
        uploadRow({
          status: i % 2 ? "ABORTED" : "REJECTED",
          createdAt: at(-6 + i / 1000),
          updatedAt: at(-6 + i / 1000),
        }),
      );
    }
    const stale = uploadRow({ status: "DONE", updatedAt: at(-8) });
    uploadTable.push(stale);

    const first = await readUploadSessions(params(), NOW);
    expect(first.settled.total).toBe(UPLOAD_SESSIONS_PAGE_SIZE + 5);
    expect(first.settled.rows).toHaveLength(UPLOAD_SESSIONS_PAGE_SIZE);
    expect(first.settled.rows[0].id).toBe(
      `up-${String(UPLOAD_SESSIONS_PAGE_SIZE + 5).padStart(3, "0")}`,
    );
    const second = await readUploadSessions(params({ settledPage: "2" }), NOW);
    expect(second.settled.page).toBe(2);
    expect(second.settled.rows.map((r) => r.id)).toEqual([
      "up-005",
      "up-004",
      "up-003",
      "up-002",
      "up-001",
    ]);
    expect(JSON.stringify([first, second])).not.toContain(stale.id);
    expect(UPLOAD_SESSIONS_PAGE_SIZE).toBeLessThanOrEqual(100);
  });

  it("lists the settled uploads by when they settled, the latest first, whatever order they began in", async () => {
    uploadTable.push(
      uploadRow({
        id: "began-first",
        status: "DONE",
        createdAt: at(-6),
        updatedAt: at(-0.1),
      }),
      uploadRow({
        id: "began-last",
        status: "ABORTED",
        createdAt: at(-2),
        updatedAt: at(-1),
      }),
    );
    const { settled } = await readUploadSessions(params(), NOW);
    expect(settled.rows.map((r) => r.id)).toEqual([
      "began-first",
      "began-last",
    ]);
  });

  it("narrows both lists to the purpose asked for", async () => {
    uploadTable.push(
      uploadRow({ id: "live-rec" }),
      uploadRow({ id: "live-file", purpose: "PRODUCT_ASSET" }),
      uploadRow({ id: "done-rec", status: "DONE" }),
      uploadRow({ id: "done-file", status: "DONE", purpose: "PRODUCT_ASSET" }),
    );
    const files = await readUploadSessions(
      params({ purpose: "PRODUCT_ASSET" }),
      NOW,
    );
    expect(files.live.rows.map((r) => r.id)).toEqual(["live-file"]);
    expect(files.settled.rows.map((r) => r.id)).toEqual(["done-file"]);
    const all = await readUploadSessions(params(), NOW);
    expect(all.live.total + all.settled.total).toBe(4);
  });

  it("reads no object key or provider upload id, redacts the reject reason and names a recording's organisation", async () => {
    uploadTable.push(
      uploadRow({
        id: "up-x",
        status: "REJECTED",
        rejectReason: "Not H.264: uploads/rec-9/file.mp4",
        occurrence: { appointment: { organizationId: "org-a" } },
      }),
      uploadRow({
        id: "up-y",
        status: "DONE",
        purpose: "PRODUCT_ASSET",
        createdAt: at(-2),
        updatedAt: at(-2),
      }),
    );
    const { settled } = await readUploadSessions(params(), NOW);
    const args = mockUploadFindMany.mock.calls[0][0];
    expect(args.select).not.toHaveProperty("storageKey");
    expect(args.select).not.toHaveProperty("r2UploadId");
    expect(args.select).not.toHaveProperty("updatedAt");
    expect(args.relationLoadStrategy).toBe("join");
    expect(settled.rows).toEqual([
      {
        id: "up-x",
        purpose: "SESSION_RECORDING",
        status: "REJECTED",
        sizeBytes: 900_000_000,
        originalName: "session-1.mp4",
        rejectReason: "Not H.264: [path]",
        expiresAt: at(1),
        createdAt: at(-1),
        uploader: person,
        organizationId: "org-a",
      },
      expect.objectContaining({ id: "up-y", organizationId: null }),
    ]);
    expect(JSON.stringify(settled)).not.toContain("uploads/");
  });

  it("names a product file's organisation from its product, and none for a consultant's own product", async () => {
    uploadTable.push(
      uploadRow({
        id: "up-org",
        purpose: "PRODUCT_ASSET",
        productAsset: { product: { organizationId: "org-p" } },
      }),
      uploadRow({
        id: "up-own",
        purpose: "PRODUCT_ASSET",
        productAsset: { product: { organizationId: null } },
      }),
      uploadRow({ id: "up-gone", purpose: "PRODUCT_ASSET" }),
    );
    const { live } = await readUploadSessions(params(), NOW);
    expect(mockUploadFindMany.mock.calls[0][0].select.productAsset).toEqual({
      select: { product: { select: { organizationId: true } } },
    });
    expect(
      Object.fromEntries(live.rows.map((r) => [r.id, r.organizationId])),
    ).toEqual({ "up-org": "org-p", "up-own": null, "up-gone": null });
    expect(JSON.stringify(live.rows)).not.toContain("productAsset");
  });
});
