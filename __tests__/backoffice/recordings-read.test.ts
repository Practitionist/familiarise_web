/** @jest-environment node */

// The back-office Recordings loaders: URL filters map to the `where`, "needs
// attention" is exactly its three cases, pages are bounded, and no object key,
// path or link reaches the output.

const mockRecordingFindMany = jest.fn();
const mockRecordingCount = jest.fn();
const mockUploadFindMany = jest.fn();
jest.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    recording: {
      findMany: (...args: unknown[]) => mockRecordingFindMany(...args),
      count: (...args: unknown[]) => mockRecordingCount(...args),
    },
    multipartUpload: {
      findMany: (...args: unknown[]) => mockUploadFindMany(...args),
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
  UPLOAD_SESSIONS_LIMIT,
  needsAttentionWhere,
  readRecordings,
  readUploadSessions,
  recordingAttention,
  recordingFiltersSchema,
  recordingsWhere,
  redactLocations,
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
  organization: null,
  meeting: { occurrence: { startsAt: at(-2), appointment: booking } },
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
        meeting: { occurrence: { startsAt: at(-1), appointment: webinar } },
      }),
      dbRow({
        id: "rec-3",
        meeting: { occurrence: { startsAt: at(-1), appointment: trial } },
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

describe("readUploadSessions", () => {
  it("reads live sessions and those changed in the last 7 days, bounded, without the object key or the provider upload id", async () => {
    mockUploadFindMany.mockResolvedValue([
      {
        id: "up-1",
        purpose: "SESSION_RECORDING",
        status: "REJECTED",
        sizeBytes: 900_000_000,
        originalName: "session.mp4",
        rejectReason: "Not H.264: uploads/rec-9/file.mp4",
        expiresAt: at(1),
        createdAt: at(-1),
        uploadedBy: person,
      },
    ]);
    const rows = await readUploadSessions(NOW);
    const args = mockUploadFindMany.mock.calls[0][0];
    expect(args).toMatchObject({
      where: {
        OR: [
          { status: { in: ["OPEN", "ASSEMBLED"] } },
          { updatedAt: { gte: at(-7) } },
        ],
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: UPLOAD_SESSIONS_LIMIT,
    });
    expect(args.select).not.toHaveProperty("storageKey");
    expect(args.select).not.toHaveProperty("r2UploadId");
    expect(rows).toEqual([
      {
        id: "up-1",
        purpose: "SESSION_RECORDING",
        status: "REJECTED",
        sizeBytes: 900_000_000,
        originalName: "session.mp4",
        rejectReason: "Not H.264: [path]",
        expiresAt: at(1),
        createdAt: at(-1),
        uploader: person,
      },
    ]);
    expect(JSON.stringify(rows)).not.toContain("uploads/");
  });
});
