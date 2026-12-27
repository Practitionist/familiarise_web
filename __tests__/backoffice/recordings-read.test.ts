/** @vitest-environment node */

// The back-office Recordings list: "needs attention" is exactly its cases for
// recordings and for uploads, both kinds page as one bounded table, a search
// reads the booking behind the session, every stored status has plain words,
// and no object key, path or link reaches the output.

import { beforeEach, describe, expect, it, vi } from "vitest";
const mockRecordingFindMany = vi.hoisted(() => vi.fn());
const mockRecordingCount = vi.hoisted(() => vi.fn());
const mockUploadFindMany = vi.hoisted(() => vi.fn());
const mockUploadCount = vi.hoisted(() => vi.fn());
vi.mock("@/lib/prisma", () => ({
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
// The cap alone; the copy job's storage and video clients are never loaded.
vi.mock("@/lib/stream/recording-transfer-service", () => ({
  MAX_TRANSFER_ATTEMPTS: 12,
}));

import {
  MultipartUploadStatus,
  RecordingRemovalReason,
  RecordingStatus,
} from "@prisma/client";

import {
  COPY_EXPIRY_WARNING_MS,
  NEAR_ATTEMPT_CAP,
  listedUploadWhere,
  needsAttentionWhere,
  readRecordingList,
  recordingAttention,
  recordingListQuerySchema,
  redactLocations,
  uploadAttention,
  uploadNeedsAttentionWhere,
} from "@/lib/backoffice/recordings-read";
import {
  RECORDINGS_PAGE_SIZE,
  recordingListSchema,
  recordingState,
  recordingStateDetail,
  type RecordingListRow,
} from "@/lib/backoffice/recording-states";

const NOW = new Date("2026-11-29T06:00:00Z");
const DAY = 24 * 60 * 60 * 1000;
const at = (days: number) => new Date(NOW.getTime() + days * DAY);

const person = { id: "u-host", name: "Ravi", email: "ravi@example.com" };
const booking = {
  id: "appt-1",
  appointmentType: "CONSULTATION",
  organizationId: null,
  consultation: {
    consultationPlan: {
      title: "Career review",
      expertProfile: { user: person },
    },
  },
  mentorship: null,
  webinar: null,
  class: null,
  trial: null,
};
const dbRecording = (over: Record<string, unknown> = {}) => ({
  id: "rec-1",
  status: "READY",
  recordedAt: at(-2),
  transferAttempts: 0,
  lastTransferError: null,
  streamUrlExpiresAt: at(12),
  removalReason: null,
  organizationId: null,
  meeting: {
    organizationId: null,
    occurrence: { startsAt: at(-2), appointment: booking },
  },
  ...over,
});
const dbUpload = (over: Record<string, unknown> = {}) => ({
  id: "up-1",
  purpose: "SESSION_RECORDING",
  status: "OPEN",
  originalName: "batch-3.mp4",
  rejectReason: null,
  expiresAt: at(1),
  createdAt: at(-1),
  updatedAt: at(-1),
  uploadedBy: person,
  occurrence: { startsAt: at(-2), appointment: booking },
  productAsset: null,
  ...over,
});

const query = (over: Record<string, string> = {}) =>
  recordingListQuerySchema.parse(over);

beforeEach(() => {
  vi.clearAllMocks();
  mockRecordingFindMany.mockResolvedValue([]);
  mockRecordingCount.mockResolvedValue(0);
  mockUploadFindMany.mockResolvedValue([]);
  mockUploadCount.mockResolvedValue(0);
});

describe("recordingListQuerySchema", () => {
  it("opens on Needs attention, and reads a bad tab or page as the default", () => {
    expect(query()).toEqual({ tab: "needs-attention", page: 1 });
    expect(query({ tab: "all", q: "  design ", page: "3" })).toEqual({
      tab: "all",
      q: "design",
      page: 3,
    });
    expect(query({ tab: "bogus", page: "-2" })).toMatchObject({
      tab: "needs-attention",
      page: 1,
    });
  });
});

describe("needs attention", () => {
  it("is a failed recording, a provider copy lapsing within 3 days, or a copy near the cap", () => {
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

  it("is an upload rejected in the last 7 days, or one still open past its deadline", () => {
    expect(uploadNeedsAttentionWhere(NOW)).toEqual({
      OR: [
        { status: "REJECTED", updatedAt: { gte: at(-7) } },
        { status: { in: ["OPEN", "ASSEMBLED"] }, expiresAt: { lt: NOW } },
      ],
    });
    // The list shows an upload at all only while it is live or recently settled.
    expect(listedUploadWhere(NOW)).toEqual({
      OR: [
        { status: { in: ["OPEN", "ASSEMBLED"] } },
        { updatedAt: { gte: at(-7) } },
      ],
    });
  });

  const recordingRow = (
    status: RecordingStatus,
    expiresInDays: number | null,
    attempts = 0,
  ) => ({
    status,
    streamUrlExpiresAt: expiresInDays === null ? null : at(expiresInDays),
    transferAttempts: attempts,
  });

  it.each([
    ["FAILED", recordingRow("FAILED", null), "FAILED"],
    ["READY, copy lapses in 2 days", recordingRow("READY", 2), "COPY_EXPIRING"],
    [
      "copying, copy lapses in 3 days",
      recordingRow("TRANSFERRING", 3),
      "COPY_EXPIRING",
    ],
    ["READY, copy already lapsed", recordingRow("READY", -1), "COPY_EXPIRING"],
    ["READY, 10 attempts", recordingRow("READY", 10, 10), "NEAR_ATTEMPT_CAP"],
    ["READY, 12 attempts", recordingRow("READY", 10, 12), "NEAR_ATTEMPT_CAP"],
    ["READY, 9 attempts, 10 days left", recordingRow("READY", 10, 9), null],
    [
      "copied, even with attempts and a near date",
      recordingRow("AVAILABLE", 1, 11),
      null,
    ],
    ["removed", recordingRow("EXPIRED", -1, 12), null],
    ["still processing", recordingRow("PROCESSING", null), null],
    ["recording", recordingRow("RECORDING", null), null],
  ])("a recording: %s", (_name, input, expected) => {
    expect(recordingAttention(input, NOW)).toBe(expected);
  });

  const uploadRow = (
    status: MultipartUploadStatus,
    expiresInDays: number,
    settledDaysAgo = 0,
  ) => ({
    status,
    expiresAt: at(expiresInDays),
    updatedAt: at(-settledDaysAgo),
  });

  it.each([
    ["rejected yesterday", uploadRow("REJECTED", -1, 1), "UPLOAD_REJECTED"],
    ["rejected 8 days ago", uploadRow("REJECTED", -9, 8), null],
    ["open past its deadline", uploadRow("OPEN", -1), "UPLOAD_STALLED"],
    [
      "being checked past its deadline",
      uploadRow("ASSEMBLED", -1),
      "UPLOAD_STALLED",
    ],
    ["open, deadline ahead", uploadRow("OPEN", 1), null],
    ["finished", uploadRow("DONE", -1), null],
    ["cancelled", uploadRow("ABORTED", -1), null],
  ])("an upload: %s", (_name, input, expected) => {
    expect(uploadAttention(input, NOW)).toBe(expected);
  });
});

describe("the state in plain words", () => {
  it("words every stored recording and upload status, with no stored token left", () => {
    const words = [
      ...Object.values(RecordingStatus).map((status) =>
        recordingState({ kind: "recording", status }),
      ),
      ...Object.values(MultipartUploadStatus).map((status) =>
        recordingState({ kind: "upload", status }),
      ),
    ];
    expect(words).toHaveLength(12);
    for (const state of words) {
      expect(state.label).toMatch(/^[A-Z][a-z]/);
      expect(state.label).not.toMatch(/[A-Z]{2}|_|Stream|bucket/);
      expect(state.tone).toBeTruthy();
    }
    expect(new Set(words.map((w) => w.label)).size).toBe(12);
    expect(recordingState({ kind: "recording", status: "AVAILABLE" })).toEqual({
      label: "Saved",
      tone: "success",
    });
    expect(recordingState({ kind: "upload", status: "REJECTED" })).toEqual({
      label: "Upload rejected",
      tone: "critical",
    });
  });

  it("says why a row needs a person, else why a recording was removed", () => {
    const row = (over: Partial<RecordingListRow>): RecordingListRow =>
      recordingListSchema.shape.rows.element.parse({
        kind: "recording",
        id: "rec-1",
        status: "EXPIRED",
        removalReason: null,
        session: null,
        sessionAt: null,
        host: null,
        recordedAt: null,
        attention: null,
        error: null,
        ...over,
      });
    expect(recordingStateDetail(row({}))).toBeNull();
    expect(recordingStateDetail(row({ attention: "COPY_EXPIRING" }))).toMatch(
      /within 3 days/,
    );
    for (const removalReason of Object.values(RecordingRemovalReason)) {
      const words = recordingStateDetail(row({ removalReason }));
      expect(words).toMatch(/^[A-Z][a-z]/);
      expect(words).not.toMatch(/Stream|_/);
    }
  });
});

describe("readRecordingList", () => {
  it("filters both kinds to what needs attention on the default tab, and to nothing more on All", async () => {
    await readRecordingList(query(), NOW);
    expect(mockRecordingCount).toHaveBeenCalledWith({
      where: { AND: [needsAttentionWhere(NOW)] },
    });
    expect(mockUploadCount).toHaveBeenCalledWith({
      where: { AND: [listedUploadWhere(NOW), uploadNeedsAttentionWhere(NOW)] },
    });

    vi.clearAllMocks();
    await readRecordingList(query({ tab: "all" }), NOW);
    expect(mockRecordingCount).toHaveBeenCalledWith({ where: { AND: [] } });
    expect(mockUploadCount).toHaveBeenCalledWith({
      where: { AND: [listedUploadWhere(NOW)] },
    });
  });

  it("searches the booking behind the session: its id, its title and the people on it", async () => {
    const id = "0193a8b2-5c4e-7abc-8def-0123456789ab";
    await readRecordingList(query({ tab: "all", q: id }), NOW);
    const recordings = JSON.stringify(mockRecordingCount.mock.calls[0][0]);
    expect(recordings).toContain(
      `{"meeting":{"occurrence":{"appointment":{"OR":[{"id":"${id}"}`,
    );
    // A product's upload has no session, so a search never lists it.
    const uploads = JSON.stringify(mockUploadCount.mock.calls[0][0]);
    expect(uploads).toContain(
      `{"occurrence":{"appointment":{"OR":[{"id":"${id}"}`,
    );

    vi.clearAllMocks();
    await readRecordingList(query({ tab: "all", q: "ravi" }), NOW);
    const text = JSON.stringify(mockRecordingCount.mock.calls[0][0]);
    expect(text).toContain('"title":{"contains":"ravi","mode":"insensitive"}');
    expect(text).toContain('"expertProfile":{"user":{"OR":[{"name"');
    expect(text).not.toContain('"id":"ravi"');
  });

  it("reads one bounded page across both kinds: uploads first, then recordings, each newest first", async () => {
    mockUploadCount.mockResolvedValue(60);
    mockRecordingCount.mockResolvedValue(500);
    mockUploadFindMany.mockResolvedValue(
      Array.from({ length: 10 }, (_, i) => dbUpload({ id: `up-${i}` })),
    );
    mockRecordingFindMany.mockResolvedValue([dbRecording()]);

    const { list } = await readRecordingList(
      query({ tab: "all", page: "2" }),
      NOW,
    );

    expect(RECORDINGS_PAGE_SIZE).toBe(50);
    // Page 2 starts at row 50: the last 10 uploads, then the first 40 recordings.
    expect(mockUploadFindMany.mock.calls[0][0]).toMatchObject({
      skip: 50,
      take: 50,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      relationLoadStrategy: "join",
    });
    expect(mockRecordingFindMany.mock.calls[0][0]).toMatchObject({
      skip: 0,
      take: 40,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      relationLoadStrategy: "join",
    });
    expect(list).toMatchObject({ total: 560, page: 2, pageSize: 50 });
    expect(list.rows.map((r) => r.kind)).toEqual([
      ...Array.from({ length: 10 }, () => "upload"),
      "recording",
    ]);
    expect(recordingListSchema.safeParse(list).success).toBe(true);

    // A page past the uploads reads recordings alone, from where the uploads ended.
    vi.clearAllMocks();
    await readRecordingList(query({ tab: "all", page: "3" }), NOW);
    expect(mockUploadFindMany).not.toHaveBeenCalled();
    expect(mockRecordingFindMany.mock.calls[0][0]).toMatchObject({
      skip: 40,
      take: 50,
    });
  });

  it("reads metadata columns only: no object key, playback, thumbnail or provider upload id", async () => {
    mockUploadCount.mockResolvedValue(1);
    mockRecordingCount.mockResolvedValue(1);
    await readRecordingList(query({ tab: "all" }), NOW);
    const selects = JSON.stringify([
      mockRecordingFindMany.mock.calls[0][0].select,
      mockUploadFindMany.mock.calls[0][0].select,
    ]);
    expect(selects).not.toMatch(
      /storageKey|objectKey|streamUrl"|playback|thumbnail|preview|uploadId|"key"/i,
    );
  });

  it("maps a recording and an upload for the table, naming the session, its host and why it needs a person", async () => {
    mockUploadCount.mockResolvedValue(1);
    mockRecordingCount.mockResolvedValue(1);
    mockUploadFindMany.mockResolvedValue([
      dbUpload({
        status: "REJECTED",
        updatedAt: at(-1),
        rejectReason: "Not a video: products/p1/a1.pdf",
      }),
    ]);
    mockRecordingFindMany.mockResolvedValue([
      dbRecording({
        status: "FAILED",
        lastTransferError:
          "GET https://stream.example/rec/abc.mp4 returned 403",
      }),
    ]);
    const { list } = await readRecordingList(query(), NOW);
    expect(list.rows).toEqual([
      {
        kind: "upload",
        id: "up-1",
        status: "REJECTED",
        purpose: "SESSION_RECORDING",
        fileName: "batch-3.mp4",
        session: { id: "appt-1", type: "CONSULTATION", title: "Career review" },
        sessionAt: at(-2).toISOString(),
        host: person,
        recordedAt: at(-1).toISOString(),
        attention: "UPLOAD_REJECTED",
        error: "Not a video: [path]",
      },
      {
        kind: "recording",
        id: "rec-1",
        status: "FAILED",
        removalReason: null,
        session: { id: "appt-1", type: "CONSULTATION", title: "Career review" },
        sessionAt: at(-2).toISOString(),
        host: person,
        recordedAt: at(-2).toISOString(),
        attention: "FAILED",
        error: "GET [link] returned 403",
      },
    ]);
    // No link or object path reaches the output, even from a stored error.
    expect(JSON.stringify(list)).not.toMatch(
      /https?:\/\/|products\/|\.mp4 returned/,
    );
  });

  it("names the host of a group session and of a trial from the plan or trial behind it", async () => {
    mockRecordingCount.mockResolvedValue(2);
    const host = (name: string) => ({ user: { id: name, name, email: null } });
    mockRecordingFindMany.mockResolvedValue([
      dbRecording({
        id: "rec-class",
        meeting: {
          organizationId: null,
          occurrence: {
            startsAt: at(-1),
            appointment: {
              ...booking,
              appointmentType: "CLASS",
              consultation: null,
              class: {
                classPlan: { title: "Guitar", expertProfile: host("Bela") },
              },
            },
          },
        },
      }),
      dbRecording({
        id: "rec-trial",
        meeting: {
          organizationId: null,
          occurrence: {
            startsAt: at(-1),
            appointment: {
              ...booking,
              appointmentType: "TRIAL",
              consultation: null,
              trial: {
                mentorshipPlan: { title: "Mentoring" },
                expertProfile: host("Chitra"),
              },
            },
          },
        },
      }),
    ]);
    const { list } = await readRecordingList(query({ tab: "all" }), NOW);
    expect(list.rows.map((r) => [r.session?.title, r.host?.name])).toEqual([
      ["Guitar", "Bela"],
      ["Mentoring", "Chitra"],
    ]);
  });

  it("names each row's organisation for the audit: the recording's, else its session's, else its product's", async () => {
    mockUploadCount.mockResolvedValue(3);
    mockRecordingCount.mockResolvedValue(3);
    mockUploadFindMany.mockResolvedValue([
      dbUpload({
        id: "up-session",
        occurrence: {
          startsAt: at(-2),
          appointment: { ...booking, organizationId: "org-s" },
        },
      }),
      dbUpload({
        id: "up-product",
        purpose: "PRODUCT_ASSET",
        occurrence: null,
        productAsset: { product: { organizationId: "org-p" } },
      }),
      dbUpload({
        id: "up-own",
        purpose: "PRODUCT_ASSET",
        occurrence: null,
        productAsset: { product: { organizationId: null } },
      }),
    ]);
    mockRecordingFindMany.mockResolvedValue([
      dbRecording({ id: "rec-own-org", organizationId: "org-a" }),
      dbRecording({
        id: "rec-session-org",
        meeting: {
          organizationId: "org-b",
          occurrence: { startsAt: at(-2), appointment: booking },
        },
      }),
      dbRecording({ id: "rec-none" }),
    ]);
    const { list, organizationIds } = await readRecordingList(
      query({ tab: "all" }),
      NOW,
    );
    expect(organizationIds).toEqual(["org-s", "org-p", "org-a", "org-b"]);
    // A product's upload has no session to show.
    expect(list.rows[1]).toMatchObject({ session: null, sessionAt: null });
    // The tenant is for the audit alone; a row carries none.
    expect(JSON.stringify(list)).not.toContain("org-");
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
