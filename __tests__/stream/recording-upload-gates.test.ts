/**
 * @vitest-environment node
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const session = vi.hoisted(() => ({
  current: { user: { id: "host-1", expertProfileId: "cp-1" } } as unknown,
}));
vi.mock("@/lib/auth-server", () => ({
  __esModule: true,
  getSession: async () => session.current,
}));
vi.mock("@/lib/rate-limit", () => ({
  applyRateLimit: async () => null,
  streamApiLimiter: {},
}));
const r2 = vi.hoisted(() => ({
  /** Upload ids R2 no longer holds; ListParts answers NoSuchUpload for them. */
  closed: new Set<string>(),
  createR2MultipartUpload: vi.fn(async () => "u-1"),
  abortR2MultipartUpload: vi.fn(async function (_o: {
    key: string;
    uploadId: string;
    signal?: AbortSignal;
  }): Promise<{ success: boolean; error?: string }> {
    return {
      success: true,
    };
  }),
  deleteR2Object: vi.fn(async function () {
    return { success: true };
  }),
  listR2MultipartParts: vi.fn(
    async (_o: {
      key: string;
      uploadId: string;
      signal?: AbortSignal;
    }): Promise<
      Array<{ partNumber: number; size: number; etag: string }>
    > => [],
  ),
  headR2Object: vi.fn(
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
  }) => r2.listR2MultipartParts(o),
  headR2Object: (o: { key: string; signal?: AbortSignal }) =>
    r2.headR2Object(o),
  createR2MultipartUpload: (...a: unknown[]) =>
    r2.createR2MultipartUpload(...(a as [])),
  abortR2MultipartUpload: (o: {
    key: string;
    uploadId: string;
    signal?: AbortSignal;
  }) => r2.abortR2MultipartUpload(o),
  deleteR2Object: (...a: unknown[]) => r2.deleteR2Object(...(a as [])),
}));
vi.mock("@/lib/stream/recording-handlers", () => ({
  stageAndSendRecordingReadyNotifications: vi.fn(),
}));
vi.mock("@/lib/documents/upload-pipeline", () => ({
  lockAppointment: vi.fn(),
}));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

const db = vi.hoisted(() => ({
  rows: [] as unknown[],
  /** Replaces the plain row answer, to evaluate the select a test is about. */
  findMany: null as null | ((args: unknown) => unknown[]),
  create: vi.fn(async function ({ data }: { data: Record<string, unknown> }) {
    return {
      ...data,
      rejectReason: null,
      createdAt: new Date(),
    };
  }),
  updateMany: vi.fn(async function (_args: unknown) {
    return { count: 1 };
  }),
}));
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    appointmentOccurrence: {
      findMany: async (args: unknown) =>
        db.findMany ? db.findMany(args) : db.rows,
    },
    expertProfile: {
      findUnique: async () => ({ id: "cp-1" }),
      findMany: async () => [
        { id: "cp-1", userId: "host-1" },
        { id: "cp-2", userId: "host-2" },
      ],
    },
    mentorship: { findUnique: async () => null },
    multipartUpload: {
      create: (a: never) => db.create(a),
      updateMany: (a: never) => db.updateMany(a),
    },
  },
}));

import { NextRequest } from "next/server";

import { POST } from "@/app/api/stream/recordings/uploads/route";
import { R2NoSuchUploadError } from "@/lib/storage/r2-client";
import { openUploadBodySchema } from "@/lib/stream/recording-upload-contract";

const DAY = 24 * 60 * 60 * 1000;
const ago = (ms: number) => new Date(Date.now() - ms);
const plan = (over: Record<string, unknown> = {}) => ({
  expertProfileId: "cp-1",
  recordingEnabled: true,
  title: "Career talk",
  organizationId: null,
  expertProfile: { user: { name: "Host" } },
  ...over,
});

type Row = ReturnType<typeof oneToOne>;
function oneToOne(over: Record<string, unknown> = {}) {
  return {
    id: "occ-1",
    ordinal: 1,
    appointmentId: "apt-1",
    startsAt: ago(2 * 60 * 60 * 1000),
    endsAt: ago(60 * 60 * 1000),
    isTentative: false,
    deletedAt: null as Date | null,
    hostCancelledAt: null as Date | null,
    completionStatus: "COMPLETED",
    outcome: "HELD" as string | null,
    expertProfileId: null,
    meeting: {
      id: "m-1",
      isRecording: false,
      endedAt: ago(60 * 60 * 1000),
      attendanceSettledAt: ago(30 * 60 * 1000),
      presences: [],
      recordings: [],
      _count: { recordings: 0 },
      recordingConsents: [
        { userId: "learner-1", decision: "GRANTED", noticeVersion: 2 },
      ],
    } as Record<string, unknown> | null,
    multipartUploads: [] as Array<{
      id: string;
      uploadedById: string | null;
      status?: string;
      updatedAt?: Date;
      expiresAt?: Date;
      storageKey?: string;
      r2UploadId?: string;
      sizeBytes?: number;
      partSizeBytes?: number;
    }>,
    appointment: {
      id: "apt-1",
      organizationId: null,
      deletedAt: null,
      organization: null,
      consultationId: "c-1",
      webinarId: null as string | null,
      classId: null,
      mentorship: null,
      trial: null,
      occurrences: [],
      webinar: null as Record<string, unknown> | null,
      class: null,
      consultation: { consultationPlan: plan() } as Record<
        string,
        unknown
      > | null,
      participants: [{ userId: "learner-1" }],
    },
    ...over,
  };
}
function webinar(over: Partial<Row> = {}): Row {
  const base = oneToOne();
  return {
    ...base,
    appointment: {
      ...base.appointment,
      consultationId: null as unknown as string,
      consultation: null,
      webinarId: "w-1",
      webinar: { id: "w-1", webinarPlan: { ...plan(), collaborators: [] } },
    },
    meeting: { ...base.meeting, recordingConsents: [] },
    ...over,
  };
}
/** A co-host's OPEN upload inside its session TTL, so the open route does not reap it. */
const cohostUpload = () => ({
  id: "s-9",
  uploadedById: "cohost",
  status: "OPEN",
  expiresAt: new Date(Date.now() + DAY),
  updatedAt: new Date(),
});
const withMeeting = (row: Row, meeting: Record<string, unknown>) => ({
  ...row,
  meeting: { ...row.meeting, ...meeting },
});

const FINGERPRINT = "0123456789abcdef".repeat(4);
const body = (over: Record<string, unknown> = {}) => ({
  occurrenceId: "occ-1",
  originalName: "session.mp4",
  sizeBytes: 40 * 1024 * 1024,
  attested: false,
  contentFingerprint: FINGERPRINT,
  ...over,
});
const open = async (row: unknown, payload = body()) => {
  db.rows = row ? [row] : [];
  const res = await POST(
    new NextRequest("http://localhost/api/stream/recordings/uploads", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  );
  return { status: res.status, json: await res.json() };
};

/** R2 as it behaves: an upload it still holds lists its parts until it is aborted. */
const listHeldParts = async (o: { key: string; uploadId: string }) => {
  if (r2.closed.has(o.uploadId)) throw new R2NoSuchUploadError(o.key);
  return [];
};
const abortHeldUpload = async (o: { uploadId: string }) => {
  r2.closed.add(o.uploadId);
  return { success: true };
};

beforeEach(() => {
  vi.clearAllMocks();
  r2.closed.clear();
  r2.abortR2MultipartUpload.mockImplementation(abortHeldUpload);
  r2.listR2MultipartParts.mockImplementation(listHeldParts);
  r2.headR2Object.mockResolvedValue(null);
  db.findMany = null;
  session.current = { user: { id: "host-1", expertProfileId: "cp-1" } };
});

describe("POST /api/stream/recordings/uploads gates", () => {
  const consultation = (planOver: Record<string, unknown>) => {
    const row = oneToOne();
    return {
      ...row,
      appointment: {
        ...row.appointment,
        consultation: { consultationPlan: plan(planOver) },
      },
    };
  };
  it.each<[string, () => unknown, number, string]>([
    [
      "caller is not the host",
      () => consultation({ expertProfileId: "cp-other" }),
      403,
      "FORBIDDEN",
    ],
    [
      "recording is off",
      () => consultation({ recordingEnabled: false }),
      400,
      "RECORDING_NOT_ENABLED",
    ],
    [
      "session is a trial, whatever its plan records",
      () => {
        const base = oneToOne();
        return {
          ...base,
          appointment: {
            ...base.appointment,
            consultation: null,
            trial: {
              id: "t-1",
              expertProfileId: "cp-1",
              mentorshipPlan: plan(),
            },
          },
        };
      },
      400,
      "RECORDING_NOT_ENABLED",
    ],
    [
      "session has not ended",
      () => oneToOne({ endsAt: new Date(Date.now() + 60_000) }),
      409,
      "SESSION_NOT_ENDED",
    ],
    [
      "session was cancelled",
      () => oneToOne({ completionStatus: "CANCELLED" }),
      409,
      "SESSION_NOT_HELD",
    ],
    [
      "session was deleted",
      () => oneToOne({ deletedAt: ago(1000) }),
      409,
      "SESSION_NOT_HELD",
    ],
    [
      "host cancelled the session",
      () => oneToOne({ hostCancelledAt: ago(1000) }),
      409,
      "SESSION_NOT_HELD",
    ],
    [
      "learner was a no-show",
      () => oneToOne({ outcome: "LEARNER_ABSENT" }),
      409,
      "SESSION_NOT_HELD",
    ],
    [
      "host was a no-show",
      () => oneToOne({ outcome: "HOST_ABSENT" }),
      409,
      "SESSION_NOT_HELD",
    ],
    [
      "nobody joined",
      () => oneToOne({ outcome: "NOBODY_JOINED" }),
      409,
      "SESSION_NOT_HELD",
    ],
    [
      "a live recording runs",
      () => withMeeting(oneToOne(), { isRecording: true }),
      409,
      "RECORDING_IN_PROGRESS",
    ],
    [
      "the session holds five uploads",
      () => withMeeting(oneToOne(), { _count: { recordings: 5 } }),
      409,
      "RECORDING_UPLOAD_LIMIT",
    ],
    [
      "another host's upload is live",
      () => oneToOne({ multipartUploads: [cohostUpload()] }),
      409,
      "UPLOAD_IN_PROGRESS",
    ],
    [
      "retention has passed (1:1, 90 days)",
      () =>
        oneToOne({
          startsAt: ago(101 * DAY),
          endsAt: ago(100 * DAY),
          meeting: { ...oneToOne().meeting, endedAt: ago(100 * DAY) },
        }),
      409,
      "RECORDING_RETENTION_PASSED",
    ],
    [
      "a group upload is not attested",
      () => webinar(),
      400,
      "RECORDING_ATTESTATION_REQUIRED",
    ],
    [
      "a roomless group session is not classified yet",
      () =>
        webinar({
          meeting: null,
          outcome: null,
          completionStatus: "SCHEDULED",
        }),
      409,
      "SESSION_OUTCOME_PENDING",
    ],
    ["the session does not exist", () => null, 404, "NOT_FOUND"],
  ])("refuses when %s", async (_gate, row, status, code) => {
    const payload = body({
      attested: code !== "RECORDING_ATTESTATION_REQUIRED",
    });
    const res = await open(row(), payload);
    expect(openUploadBodySchema.safeParse(payload).success).toBe(true);
    expect(res).toEqual({ status, json: expect.objectContaining({ code }) });
    expect(r2.createR2MultipartUpload).not.toHaveBeenCalled();
    expect(db.create).not.toHaveBeenCalled();
  });

  it("never answers another host's live upload id", async () => {
    const res = await open(oneToOne({ multipartUploads: [cohostUpload()] }));
    expect(res.status).toBe(409);
    expect(res.json.code).toBe("UPLOAD_IN_PROGRESS");
    expect(res.json).not.toHaveProperty("uploadId");
    expect(JSON.stringify(res.json)).not.toContain("s-9");
  });

  it("answers the caller's own live upload with its id, to resume", async () => {
    const res = await open(
      oneToOne({
        multipartUploads: [{ id: "s-mine", uploadedById: "host-1" }],
      }),
    );
    expect(res).toEqual({
      status: 409,
      json: expect.objectContaining({
        code: "UPLOAD_IN_PROGRESS",
        uploadId: "s-mine",
      }),
    });
  });

  it.each([
    ["an unauthenticated caller", null, 401],
    [
      "a caller with no expert profile",
      { user: { id: "u-2", expertProfileId: null } },
      403,
    ],
  ])("refuses %s", async (_label, who, status) => {
    session.current = who;
    expect((await open(oneToOne())).status).toBe(status);
  });

  it.each([
    ["a file over 2 GiB", body({ sizeBytes: 2 * 1024 ** 3 + 1 })],
    ["an empty file", body({ sizeBytes: 0 })],
    [
      "no attested flag",
      {
        occurrenceId: "occ-1",
        originalName: "a.mp4",
        sizeBytes: 10,
        contentFingerprint: FINGERPRINT,
      },
    ],
    [
      "no content fingerprint",
      {
        occurrenceId: "occ-1",
        originalName: "a.mp4",
        sizeBytes: 10,
        attested: false,
      },
    ],
    ["a short fingerprint", body({ contentFingerprint: "ab".repeat(31) })],
    [
      "an uppercase fingerprint",
      body({ contentFingerprint: FINGERPRINT.toUpperCase() }),
    ],
    ["a non-hex fingerprint", body({ contentFingerprint: "g".repeat(64) })],
    ["a NUL in the file name", body({ originalName: "talk\u0000.mp4" })],
  ])("refuses %s as invalid input", async (_label, payload) => {
    expect(await open(oneToOne(), payload as ReturnType<typeof body>)).toEqual({
      status: 400,
      json: expect.objectContaining({ code: "INVALID_INPUT" }),
    });
  });

  it("keeps any other Unicode file name valid", () => {
    expect(
      openUploadBodySchema.safeParse(body({ originalName: "कक्षा १ – 😀.mp4" }))
        .success,
    ).toBe(true);
  });

  it("opens: one R2 upload under the recording's key, then an OPEN session expiring in 24 h", async () => {
    const res = await open(oneToOne());
    expect(res.status).toBe(201);
    const [{ data }] = db.create.mock.calls[0] as [
      { data: Record<string, unknown> },
    ];
    expect(data).toMatchObject({
      purpose: "SESSION_RECORDING",
      status: "OPEN",
      occurrenceId: "occ-1",
      uploadedById: "host-1",
      sizeBytes: 40 * 1024 * 1024,
      partSizeBytes: 16 * 1024 * 1024,
      r2UploadId: "u-1",
      contentFingerprint: FINGERPRINT,
    });
    expect(data.storageKey).toBe(
      `recordings/${data.recordingId}/upload-${data.id}.mp4`,
    );
    expect((data.expiresAt as Date).getTime() - Date.now()).toBeGreaterThan(
      23.9 * 60 * 60 * 1000,
    );
    expect(res.json).toMatchObject({
      status: "OPEN",
      partCount: 3,
      uploadedPartNumbers: [],
      contentFingerprint: FINGERPRINT,
    });
  });

  it("a lost race for the session's one live slot answers 409 and aborts the R2 upload it created", async () => {
    db.create.mockRejectedValueOnce(
      Object.assign(new Error("dup"), { code: "P2002" }),
    );
    const res = await open(oneToOne());
    expect(res).toEqual({
      status: 409,
      json: expect.objectContaining({ code: "UPLOAD_IN_PROGRESS" }),
    });
    expect(r2.abortR2MultipartUpload).toHaveBeenCalledWith(
      expect.objectContaining({ uploadId: "u-1" }),
    );
  });
});

describe("the five-upload limit", () => {
  type Where = Record<string, unknown>;
  /** One field of a Prisma `where`: equality, `not`, `in` or `notIn`. */
  const matches = (value: unknown, cond: unknown) => {
    if (cond && typeof cond === "object") {
      const c = cond as { not?: unknown; in?: unknown[]; notIn?: unknown[] };
      if ("not" in c) return value !== c.not;
      if (c.in) return c.in.includes(value);
      if (c.notIn) return !c.notIn.includes(value);
    }
    return value === cond;
  };
  /** Counts the session's recordings with the `_count` filter the gate select carries. */
  const counted = (recordings: Array<Record<string, string>>) => {
    db.findMany = (args) => {
      const where = (
        args as {
          select: {
            meeting: {
              select: {
                _count: { select: { recordings: { where: Where } } };
              };
            };
          };
        }
      ).select.meeting.select._count.select.recordings.where;
      const n = recordings.filter((r) =>
        Object.entries(where).every(([k, cond]) => matches(r[k], cond)),
      ).length;
      return [withMeeting(oneToOne(), { _count: { recordings: n } })];
    };
  };
  const uploaded = (status: string) => ({ origin: "UPLOAD", status });

  it("refuses a sixth upload while five are present", async () => {
    counted(Array.from({ length: 5 }, () => uploaded("AVAILABLE")));
    const res = await open(oneToOne());
    expect(res).toEqual({
      status: 409,
      json: expect.objectContaining({ code: "RECORDING_UPLOAD_LIMIT" }),
    });
  });

  it("opens once the host removed one of five", async () => {
    counted([
      ...Array.from({ length: 4 }, () => uploaded("AVAILABLE")),
      uploaded("EXPIRED"),
    ]);
    expect((await open(oneToOne())).status).toBe(201);
  });

  it("does not count recordings Stream made", async () => {
    counted([
      ...Array.from({ length: 4 }, () => uploaded("AVAILABLE")),
      { origin: "STREAM", status: "AVAILABLE" },
    ]);
    expect((await open(oneToOne())).status).toBe(201);
  });
});

describe("a failed session insert", () => {
  it("aborts the R2 upload it created and answers a server error", async () => {
    db.create.mockRejectedValueOnce(new Error("connection reset"));
    const res = await open(oneToOne());
    expect(res.status).toBe(500);
    expect(r2.abortR2MultipartUpload).toHaveBeenCalledWith({
      key: expect.stringMatching(/^recordings\/.+\.mp4$/),
      uploadId: "u-1",
    });
  });
});

describe("1:1 consent matrix", () => {
  const consents = (
    rows: { userId: string; decision: string; noticeVersion: number }[],
    learners = ["learner-1"],
  ) => {
    const row = withMeeting(oneToOne(), { recordingConsents: rows });
    return {
      ...row,
      appointment: {
        ...row.appointment,
        participants: learners.map((userId) => ({ userId })),
      },
    };
  };
  it.each<[string, unknown, number, string | null]>([
    [
      "no Meeting row",
      oneToOne({
        meeting: null,
        outcome: "OFFLINE",
        completionStatus: "UNVERIFIED",
      }),
      409,
      "RECORDING_CONSENT_MISSING",
    ],
    ["no consent row", consents([]), 409, "RECORDING_CONSENT_MISSING"],
    [
      "GRANTED",
      consents([
        { userId: "learner-1", decision: "GRANTED", noticeVersion: 2 },
      ]),
      201,
      null,
    ],
    [
      "a yes to an older notice",
      consents([
        { userId: "learner-1", decision: "GRANTED", noticeVersion: 1 },
      ]),
      409,
      "RECORDING_CONSENT_MISSING",
    ],
    [
      "DECLINED",
      consents([
        { userId: "learner-1", decision: "DECLINED", noticeVersion: 2 },
      ]),
      409,
      "RECORDING_DECLINED",
    ],
    [
      "one learner granted, one undecided",
      consents(
        [{ userId: "a", decision: "GRANTED", noticeVersion: 2 }],
        ["a", "b"],
      ),
      409,
      "RECORDING_CONSENT_MISSING",
    ],
    [
      "one granted, one declined",
      consents(
        [
          { userId: "a", decision: "GRANTED", noticeVersion: 2 },
          { userId: "b", decision: "DECLINED", noticeVersion: 2 },
        ],
        ["a", "b"],
      ),
      409,
      "RECORDING_DECLINED",
    ],
  ])("%s", async (_label, row, status, code) => {
    const res = await open(row);
    expect(res.status).toBe(status);
    expect(res.json.code).toBe(code ?? undefined);
    // The reason names nobody.
    expect(JSON.stringify(res.json)).not.toMatch(/learner-1|"a"|"b"/);
  });
});

describe("group attestation", () => {
  it("opens a group upload once the host attests", async () => {
    const res = await open(webinar(), body({ attested: true }));
    expect(res.status).toBe(201);
  });
});

describe("an expired live upload at open", () => {
  const live = (
    expiresAt: Date,
    uploadedById = "host-2",
    over: { status?: string; updatedAt?: Date } = {},
  ) => ({
    id: "s-old",
    uploadedById,
    status: "OPEN",
    updatedAt: ago(2 * DAY),
    expiresAt,
    storageKey: "recordings/r-old/upload-s-old.mp4",
    r2UploadId: "u-old",
    sizeBytes: 100,
    partSizeBytes: 16 * 1024 * 1024,
    ...over,
  });
  const expiredWhere = {
    id: "s-old",
    purpose: "SESSION_RECORDING",
    OR: [
      { status: "OPEN", expiresAt: { lte: expect.any(Date) } },
      { status: "ASSEMBLED", updatedAt: { lte: expect.any(Date) } },
    ],
  };

  it("no longer blocks: it is CAS-aborted and released, then the new session opens", async () => {
    const res = await open(oneToOne({ multipartUploads: [live(ago(1000))] }));
    expect(res.status).toBe(201);
    // R2 still listed the upload: it is aborted there, then read again and found gone before the CAS.
    expect(r2.listR2MultipartParts).toHaveBeenCalledTimes(2);
    expect(r2.headR2Object).toHaveBeenCalledTimes(1);
    expect(r2.abortR2MultipartUpload.mock.invocationCallOrder[0]).toBeLessThan(
      db.updateMany.mock.invocationCallOrder[0],
    );
    expect(db.updateMany).toHaveBeenCalledWith({
      where: expiredWhere,
      data: { status: "ABORTED" },
    });
    expect(r2.abortR2MultipartUpload).toHaveBeenCalledWith({
      key: "recordings/r-old/upload-s-old.mp4",
      uploadId: "u-old",
      signal: expect.any(AbortSignal),
    });
    expect(r2.deleteR2Object).toHaveBeenCalledWith({
      key: "recordings/r-old/upload-s-old.mp4",
      signal: expect.any(AbortSignal),
    });
    expect(db.create).toHaveBeenCalledTimes(1);
  });

  it("an assembled upload past its session TTL but inside its own window answers UPLOAD_IN_PROGRESS with its id, unreaped", async () => {
    const res = await open(
      oneToOne({
        multipartUploads: [
          live(ago(1000), "host-1", {
            status: "ASSEMBLED",
            updatedAt: ago(60 * 60 * 1000),
          }),
        ],
      }),
    );
    expect(res).toEqual({
      status: 409,
      json: expect.objectContaining({
        code: "UPLOAD_IN_PROGRESS",
        uploadId: "s-old",
      }),
    });
    expect(db.updateMany).not.toHaveBeenCalled();
    expect(r2.deleteR2Object).not.toHaveBeenCalled();
    expect(r2.createR2MultipartUpload).not.toHaveBeenCalled();
  });

  it("an assembled upload past its 3-day window is reaped, then the new session opens", async () => {
    const res = await open(
      oneToOne({
        multipartUploads: [
          live(ago(2 * DAY), "host-1", {
            status: "ASSEMBLED",
            updatedAt: ago(3 * DAY + 60_000),
          }),
        ],
      }),
    );
    expect(res.status).toBe(201);
    expect(db.updateMany).toHaveBeenCalledWith({
      where: expiredWhere,
      data: { status: "ABORTED" },
    });
    expect(db.create).toHaveBeenCalledTimes(1);
  });

  it("opens even when R2 refuses the release; the row stays ABORTED for the sweep", async () => {
    r2.abortR2MultipartUpload
      .mockImplementationOnce(abortHeldUpload)
      .mockResolvedValueOnce({ success: false, error: "HTTP 503" });
    const res = await open(oneToOne({ multipartUploads: [live(ago(1000))] }));
    expect(res.status).toBe(201);
    expect(db.updateMany).toHaveBeenCalledTimes(1);
    // The release after the CAS ran and met the refusal.
    expect(r2.abortR2MultipartUpload).toHaveBeenCalledTimes(2);
    await expect(
      r2.abortR2MultipartUpload.mock.results[1]!.value,
    ).resolves.toEqual({ success: false, error: "HTTP 503" });
    expect(r2.deleteR2Object).toHaveBeenCalledTimes(1);
  });

  it("an unexpired session still answers UPLOAD_IN_PROGRESS and is left alone", async () => {
    const res = await open(
      oneToOne({
        multipartUploads: [live(new Date(Date.now() + 60_000), "host-1")],
      }),
    );
    expect(res).toEqual({
      status: 409,
      json: expect.objectContaining({
        code: "UPLOAD_IN_PROGRESS",
        uploadId: "s-old",
      }),
    });
    expect(db.updateMany).not.toHaveBeenCalled();
    expect(r2.createR2MultipartUpload).not.toHaveBeenCalled();
  });

  it("is not reaped when another gate also blocks, and that gate answers", async () => {
    const row = withMeeting(oneToOne({ multipartUploads: [live(ago(1000))] }), {
      _count: { recordings: 5 },
    });
    const res = await open(row);
    expect(res).toEqual({
      status: 409,
      json: expect.objectContaining({ code: "RECORDING_UPLOAD_LIMIT" }),
    });
    expect(db.updateMany).not.toHaveBeenCalled();
    expect(r2.listR2MultipartParts).not.toHaveBeenCalled();
  });

  it("an expired OPEN upload R2 completed answers UPLOAD_IN_PROGRESS with its id, promoted and not deleted", async () => {
    r2.listR2MultipartParts.mockRejectedValue(new R2NoSuchUploadError("s-old"));
    r2.headR2Object.mockResolvedValue({ contentLength: 100 });
    const res = await open(
      oneToOne({ multipartUploads: [live(ago(1000), "host-1")] }),
    );
    expect(res).toEqual({
      status: 409,
      json: expect.objectContaining({
        code: "UPLOAD_IN_PROGRESS",
        uploadId: "s-old",
      }),
    });
    expect(r2.listR2MultipartParts).toHaveBeenCalledWith({
      key: "recordings/r-old/upload-s-old.mp4",
      uploadId: "u-old",
      signal: expect.any(AbortSignal),
    });
    expect(db.updateMany).toHaveBeenCalledTimes(1);
    expect(db.updateMany).toHaveBeenCalledWith({
      where: { id: "s-old", status: "OPEN" },
      data: { status: "ASSEMBLED" },
    });
    expect(r2.abortR2MultipartUpload).not.toHaveBeenCalled();
    expect(r2.deleteR2Object).not.toHaveBeenCalled();
    expect(r2.createR2MultipartUpload).not.toHaveBeenCalled();
  });

  it("a completion that commits between the listing and the abort refuses the new upload and keeps the completed one", async () => {
    r2.listR2MultipartParts.mockResolvedValueOnce([
      { partNumber: 1, size: 100, etag: "e" },
    ]);
    // The first host's complete commits at R2 first; R2 answers the abort of a completed upload with success.
    r2.abortR2MultipartUpload.mockImplementationOnce(async (o) => {
      r2.closed.add(o.uploadId);
      r2.headR2Object.mockResolvedValue({ contentLength: 100 });
      return { success: true };
    });
    const res = await open(
      oneToOne({ multipartUploads: [live(ago(1000), "host-1")] }),
    );
    expect(res).toEqual({
      status: 409,
      json: expect.objectContaining({
        code: "UPLOAD_IN_PROGRESS",
        uploadId: "s-old",
      }),
    });
    expect(r2.abortR2MultipartUpload).toHaveBeenCalledTimes(1);
    expect(db.updateMany).toHaveBeenCalledTimes(1);
    expect(db.updateMany).toHaveBeenCalledWith({
      where: { id: "s-old", status: "OPEN" },
      data: { status: "ASSEMBLED" },
    });
    expect(r2.deleteR2Object).not.toHaveBeenCalled();
    expect(r2.createR2MultipartUpload).not.toHaveBeenCalled();
  });

  /** An expired OPEN upload R2 could not settle: the caller is told it is in progress and nothing is deleted. */
  const expectLeftInProgress = async () => {
    const res = await open(
      oneToOne({ multipartUploads: [live(ago(1000), "host-1")] }),
    );
    expect(res).toEqual({
      status: 409,
      json: expect.objectContaining({
        code: "UPLOAD_IN_PROGRESS",
        uploadId: "s-old",
      }),
    });
    expect(db.updateMany).not.toHaveBeenCalled();
    expect(r2.deleteR2Object).not.toHaveBeenCalled();
  };

  it.each([
    [
      "the abort is refused",
      () => {
        r2.listR2MultipartParts.mockResolvedValueOnce([]);
        r2.abortR2MultipartUpload.mockResolvedValueOnce({
          success: false,
          error: "HTTP 503",
        });
      },
    ],
    [
      "the listing after the abort answers 500",
      () => {
        r2.listR2MultipartParts
          .mockResolvedValueOnce([])
          .mockRejectedValueOnce(
            new Error("R2 ListParts failed (500 Internal Server Error)"),
          );
      },
    ],
  ])(
    "when %s for an expired OPEN upload R2 still lists, deletes nothing and answers UPLOAD_IN_PROGRESS",
    async (_label, arrange) => {
      arrange();
      await expectLeftInProgress();
      expect(r2.createR2MultipartUpload).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      "ListParts answers 500",
      () => {
        r2.listR2MultipartParts.mockRejectedValue(
          new Error("R2 ListParts failed (500 Internal Server Error)"),
        );
      },
    ],
    [
      "HEAD answers 500",
      () => {
        r2.listR2MultipartParts.mockRejectedValue(
          new R2NoSuchUploadError("s-old"),
        );
        r2.headR2Object.mockRejectedValue(
          new Error("R2 HEAD failed (500 Internal Server Error)"),
        );
      },
    ],
  ])(
    "when %s for an expired OPEN upload, deletes nothing and answers UPLOAD_IN_PROGRESS",
    async (_label, arrange) => {
      arrange();
      await expectLeftInProgress();
      expect(r2.abortR2MultipartUpload).not.toHaveBeenCalled();
      expect(r2.createR2MultipartUpload).not.toHaveBeenCalled();
    },
  );

  it("two opens racing the reap: one CAS wins, one insert wins, the other answers 409", async () => {
    db.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });
    db.create.mockImplementationOnce(async function ({
      data,
    }: {
      data: Record<string, unknown>;
    }) {
      return {
        ...data,
        rejectReason: null,
        createdAt: new Date(),
      };
    });
    db.create.mockRejectedValueOnce(
      Object.assign(new Error("dup"), { code: "P2002" }),
    );
    const row = oneToOne({ multipartUploads: [live(ago(1000))] });
    const [a, b] = await Promise.all([open(row), open(row)]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    expect(db.updateMany).toHaveBeenCalledTimes(2);
    // Only the CAS winner released the expired session's storage.
    expect(r2.deleteR2Object).toHaveBeenCalledTimes(1);
  });
});

/** The occurrence is assigned to another expert than the plan's owner, who is uploading. */
it.each<[string, Record<string, unknown>, number, string | null]>([
  ["did not take part", {}, 201, null],
  [
    "took part and never answered",
    { presences: [{ userId: "host-2" }] },
    409,
    "RECORDING_CONSENT_MISSING",
  ],
  [
    "may have taken part, before Stream's record is stored",
    { attendanceSettledAt: null },
    409,
    "SESSION_OUTCOME_PENDING",
  ],
  [
    "took part and agreed",
    {
      presences: [{ userId: "host-2" }],
      recordingConsents: [
        { userId: "learner-1", decision: "GRANTED", noticeVersion: 2 },
        { userId: "host-2", decision: "GRANTED", noticeVersion: 2 },
      ],
    },
    201,
    null,
  ],
])(
  "a 1:1 upload where the second host %s",
  async (_l, meeting, status, code) => {
    const res = await open(
      withMeeting({ ...oneToOne(), expertProfileId: "cp-2" } as never, meeting),
    );
    expect(res.status).toBe(status);
    expect(res.json.code).toBe(code ?? undefined);
  },
);
