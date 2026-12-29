/**
 * @vitest-environment node
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { audio, concat, ftyp, moov, video } from "../fixtures/mp4";

/** Every R2 call and transaction boundary, in order: no R2 call may sit inside the transaction. */
const events: string[] = vi.hoisted(() => []);
const file = await vi.hoisted(async () => {
  const { audio, concat, ftyp, moov, video } = await import("../fixtures/mp4");
  return { bytes: concat(ftyp(), moov(video(), audio())) };
});
/** The signal each R2 read got, and a HEAD a test makes hang. */
const probe = vi.hoisted(() => ({
  signals: [] as Array<AbortSignal | undefined>,
  head: null as null | ((signal?: AbortSignal) => Promise<unknown>),
}));

vi.mock("@/lib/auth-server", () => ({
  __esModule: true,
  getSession: async () => ({
    user: { id: "host-1", expertProfileId: "cp-1" },
  }),
}));
vi.mock("@/lib/rate-limit", () => ({
  applyRateLimit: async () => null,
  streamApiLimiter: {},
}));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("@/lib/storage/r2-client", async () => ({
  ...(await vi.importActual<typeof import("@/lib/storage/r2-client")>(
    "@/lib/storage/r2-client",
  )),
  headR2Object: async (o: { signal?: AbortSignal }) => {
    events.push("r2:head");
    probe.signals.push(o.signal);
    if (probe.head) return probe.head(o.signal);
    return { contentLength: file.bytes.length, etag: '"e"' };
  },
  getR2ObjectRange: async (o: {
    start: number;
    endInclusive: number;
    signal?: AbortSignal;
  }) => {
    events.push("r2:range");
    probe.signals.push(o.signal);
    return file.bytes.slice(o.start, o.endInclusive + 1);
  },
  abortR2MultipartUpload: async () => {
    events.push("r2:abort");
    return { success: true };
  },
  deleteR2Object: async () => {
    events.push("r2:delete");
    return { success: true };
  },
}));
const announce = vi.hoisted(() =>
  vi.fn(async () => {
    events.push("announce");
  }),
);
vi.mock("@/lib/stream/recording-handlers", () => ({
  stageAndSendRecordingReadyNotifications: (...a: unknown[]) =>
    announce(...(a as [])),
}));
/** The uploader's bells and emails as staged, each on the transaction that settled the upload. */
const staged: Array<{
  kind: "bell" | "email";
  input: Record<string, unknown>;
}> = vi.hoisted(() => []);
vi.mock("@/lib/novu/stage-bell", () => ({
  stageBell: async (_tx: unknown, input: Record<string, unknown>) => {
    events.push("bell");
    staged.push({ kind: "bell", input });
  },
}));
vi.mock("@/lib/email/senders/booking", async () => ({
  ...(await vi.importActual<typeof import("@/lib/email/senders/booking")>(
    "@/lib/email/senders/booking",
  )),
  stageDocumentAndRecordingEmail: async (
    _tx: unknown,
    input: Record<string, unknown>,
  ) => {
    events.push("email");
    staged.push({ kind: "email", input });
  },
}));
vi.mock("@/lib/novu/humanize", async () => ({
  ...(await vi.importActual<typeof import("@/lib/novu/humanize")>(
    "@/lib/novu/humanize",
  )),
  resolveRecipientTimezones: async () => new Map(),
  formatNotificationDateTime: () => "28 Nov 2026, 2:30 pm",
}));
/** Runs while the appointment lock is taken, as a concurrent request committing meanwhile would. */
const whileLocking = vi.hoisted(() => ({ run: null as null | (() => void) }));
vi.mock("@/lib/documents/upload-pipeline", () => ({
  lockAppointment: async () => {
    events.push("lock");
    whileLocking.run?.();
  },
}));

const state = vi.hoisted(() => ({
  upload: null as Record<string, unknown> | null,
  rows: [] as unknown[],
  /** The status the session holds when the final CAS runs. */
  statusAtCommit: "ASSEMBLED",
  /** The status a read on `tx` after the lock sees. */
  statusOnTx: "ASSEMBLED",
  /** Whether the plan's organisation still counts the caller as its active expert. */
  activeExpert: true,
  /** Postgres refuses every statement of an aborted transaction until it rolls back to a savepoint. */
  txAborted: false,
}));
const sql: string[] = vi.hoisted(() => []);
const unlessAborted = vi.hoisted(() => () => {
  if (state.txAborted) {
    throw Object.assign(new Error("current transaction is aborted"), {
      code: "25P02",
    });
  }
});
const tx = vi.hoisted(() => ({
  orgMembership: { count: async () => (state.activeExpert ? 1 : 0) },
  meeting: {
    create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
      unlessAborted();
      return { id: "m-new", ...data };
    }),
    findUnique: vi.fn(async (): Promise<unknown> => {
      unlessAborted();
      return null;
    }),
  },
  $executeRaw: vi.fn(async (strings: TemplateStringsArray) => {
    const text = strings.join("?");
    sql.push(text);
    if (text.startsWith("ROLLBACK TO SAVEPOINT")) state.txAborted = false;
    else unlessAborted();
    return 0;
  }),
  recording: {
    create: vi.fn(async () => {
      unlessAborted();
      // The first verify already committed this pre-allocated id.
      if (state.statusOnTx === "DONE") {
        throw Object.assign(new Error("dup"), { code: "P2002" });
      }
      return {};
    }),
  },
  appointmentOccurrence: {
    findMany: async () => state.rows,
    findUnique: async () => ({
      startsAt,
      appointmentId: "apt-1",
      appointment: { organizationId: null },
    }),
  },
  mentorship: { findUnique: async () => null },
  multipartUpload: {
    findUnique: vi.fn(async () => {
      unlessAborted();
      return { status: state.statusOnTx };
    }),
    updateMany: vi.fn(
      async ({
        where,
        data,
      }: {
        where: { status: string };
        data: { status: string };
      }) => {
        events.push(`cas:${where.status}->${data.status}`);
        const current =
          data.status === "DONE" ? state.statusAtCommit : "ASSEMBLED";
        return { count: current === where.status ? 1 : 0 };
      },
    ),
  },
}));
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    multipartUpload: {
      findFirst: async () => state.upload,
      updateMany: (a: never) => tx.multipartUpload.updateMany(a),
    },
    appointmentOccurrence: { findMany: async () => state.rows },
    expertProfile: { findUnique: async () => ({ id: "cp-1" }) },
    mentorship: { findUnique: async () => null },
    $transaction: async (fn: (t: typeof tx) => Promise<unknown>) => {
      events.push("tx:begin");
      try {
        return await fn(tx);
      } finally {
        events.push("tx:end");
      }
    },
  },
}));

import { NextRequest } from "next/server";

import { POST } from "@/app/api/stream/recordings/uploads/[uploadId]/verify/route";
import type { UploadSession } from "@/lib/storage/multipart-upload";
import { verifyRecordingUpload } from "@/lib/stream/recording-upload";

const created = new Date("2026-11-28T09:00:00Z");
const upload = (over: Record<string, unknown> = {}) => ({
  id: "s-1",
  status: "ASSEMBLED",
  storageKey: "recordings/r-1/upload-s-1.mp4",
  r2UploadId: "u-1",
  sizeBytes: file.bytes.length,
  partSizeBytes: 16 * 1024 * 1024,
  originalName: "talk.mp4",
  occurrenceId: "occ-1",
  recordingId: "r-1",
  uploadedById: "host-1",
  rejectReason: null,
  expiresAt: new Date(Date.now() + 60_000),
  createdAt: created,
  ...over,
});
const plan = {
  expertProfileId: "cp-1",
  recordingEnabled: true,
  title: "Python",
  organizationId: null as string | null,
  expertProfile: { user: { name: "Host" } },
};
const startsAt = vi.hoisted(() => new Date(Date.now() - 3 * 60 * 60 * 1000));
const endsAt = new Date(Date.now() - 2 * 60 * 60 * 1000);
const gateRow = (over: Record<string, unknown> = {}) => ({
  id: "occ-1",
  ordinal: 1,
  appointmentId: "apt-1",
  startsAt,
  endsAt,
  isTentative: false,
  deletedAt: null,
  hostCancelledAt: null,
  completionStatus: "UNVERIFIED",
  outcome: "OFFLINE",
  expertProfileId: null,
  meeting: null,
  multipartUploads: [{ id: "s-1", uploadedById: "host-1" }],
  appointment: {
    id: "apt-1",
    organizationId: "org-1",
    deletedAt: null,
    organization: { streamRecordingRetentionDays: null },
    consultationId: null,
    webinarId: null,
    classId: "cls-1",
    mentorship: null,
    trial: null,
    occurrences: [{ endsAt }],
    webinar: null,
    class: { id: "cls-1", classPlan: { ...plan, collaborators: [] } },
    consultation: null,
    participants: [],
  },
  ...over,
});

const verify = async () => {
  const res = await POST(
    new NextRequest(
      "http://localhost/api/stream/recordings/uploads/s-1/verify",
      { method: "POST" },
    ),
    { params: Promise.resolve({ uploadId: "s-1" }) },
  );
  return { status: res.status, json: await res.json() };
};
const insideTx = () =>
  events.slice(events.indexOf("tx:begin"), events.indexOf("tx:end"));

beforeEach(() => {
  vi.clearAllMocks();
  events.length = 0;
  file.bytes = concat(ftyp(), moov(video(), audio()));
  state.upload = upload();
  state.rows = [gateRow()];
  state.statusAtCommit = "ASSEMBLED";
  state.statusOnTx = "ASSEMBLED";
  state.activeExpert = true;
  state.txAborted = false;
  sql.length = 0;
  whileLocking.run = null;
  probe.signals.length = 0;
  probe.head = null;
  staged.length = 0;
});

describe("the server probe's deadline", () => {
  it("passes one signal to the HEAD and to every range read", async () => {
    expect((await verify()).status).toBe(200);
    const [head, ...ranges] = probe.signals;
    expect(head).toBeInstanceOf(AbortSignal);
    expect(ranges.length).toBeGreaterThan(0);
    for (const signal of ranges) expect(signal).toBe(head);
  });

  it("cuts a HEAD that never answers at the same deadline and opens no transaction", async () => {
    vi.useFakeTimers();
    try {
      let headStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        headStarted = resolve;
      });
      probe.head = (signal) =>
        new Promise((_resolve, reject) => {
          headStarted();
          signal?.addEventListener("abort", () => reject(signal.reason));
        });
      const pending = verify();
      await started;
      await vi.advanceTimersByTimeAsync(15_000);
      expect(await pending).toEqual({
        status: 503,
        json: expect.objectContaining({ code: "STORAGE_UNAVAILABLE" }),
      });
      expect(events).toEqual(["r2:head"]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("POST /api/stream/recordings/uploads/[id]/verify", () => {
  it("keeps an upload to an organisation's class only from its active expert", async () => {
    const row = gateRow();
    row.appointment.class.classPlan.organizationId = "org-1";
    state.rows = [row];
    expect((await verify()).status).toBe(200);

    state.activeExpert = false;
    expect((await verify()).status).toBe(403);
    expect(tx.recording.create).toHaveBeenCalledTimes(1);
  });

  it("creates the Meeting when absent, born ended and settled so no sweep reads Stream for it", async () => {
    const res = await verify();
    expect(res).toEqual({
      status: 200,
      json: { status: "DONE", recordingId: "r-1" },
    });
    expect(tx.meeting.create).toHaveBeenCalledWith({
      data: {
        appointmentOccurrenceId: "occ-1",
        streamCallId: "occurrence-occ-1",
        organizationId: "org-1",
        endedAt: endsAt,
        endedReason: "STREAM_NOT_FOUND",
        attendanceSettledAt: expect.any(Date),
        platform: "STREAM",
      },
    });
    expect(tx.recording.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        id: "r-1",
        title: expect.stringMatching(/^Class: Python - /),
        recordingUrl: null,
        durationInMinutes: 2,
        recordedAt: startsAt,
        status: "AVAILABLE",
        storageType: "PLATFORM",
        origin: "UPLOAD",
        storagePath: "recordings/r-1/upload-s-1.mp4",
        resolution: "1280x720",
        codec: "h264",
        uploadedById: "host-1",
        uploadAttestedAt: created,
        meetingId: "m-new",
        organizationId: "org-1",
      }),
    });
    expect(events).toEqual([
      "r2:head",
      "r2:range",
      "tx:begin",
      "lock",
      "cas:ASSEMBLED->DONE",
      "tx:end",
      "announce",
    ]);
  });

  it("reuses an existing Meeting and stamps no attestation on a 1:1", async () => {
    const row = gateRow({
      meeting: {
        id: "m-1",
        isRecording: false,
        endedAt: endsAt,
        attendanceSettledAt: endsAt,
        presences: [],
        recordings: [],
        _count: { recordings: 0 },
        recordingConsents: [
          { userId: "learner-1", decision: "GRANTED", noticeVersion: 2 },
        ],
      },
    });
    state.rows = [
      {
        ...row,
        appointment: {
          ...row.appointment,
          classId: null,
          class: null,
          consultationId: "c-1",
          consultation: { consultationPlan: plan },
          participants: [{ userId: "learner-1" }],
        },
      },
    ];
    expect((await verify()).status).toBe(200);
    expect(tx.meeting.create).not.toHaveBeenCalled();
    expect(tx.recording.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        meetingId: "m-1",
        uploadAttestedAt: null,
      }),
    });
  });

  it("loses cleanly when erasure or a cancel aborted the session meanwhile", async () => {
    state.statusAtCommit = "ABORTED";
    const res = await verify();
    expect(res).toEqual({
      status: 409,
      json: expect.objectContaining({ code: "UPLOAD_CLOSED" }),
    });
    expect(announce).not.toHaveBeenCalled();
    expect(insideTx().some((e) => e.startsWith("r2:"))).toBe(false);
  });

  it("verifies an ASSEMBLED session whose 24-hour session TTL has passed", async () => {
    state.upload = upload({ expiresAt: new Date(Date.now() - 60_000) });
    expect(await verify()).toEqual({
      status: 200,
      json: { status: "DONE", recordingId: "r-1" },
    });
  });

  it("verify after abort answers closed and touches nothing", async () => {
    state.upload = upload({ status: "ABORTED" });
    expect((await verify()).json.code).toBe("UPLOAD_CLOSED");
    expect(events).toEqual([]);
  });

  it("rejects an HEVC file before any transaction and deletes its object", async () => {
    file.bytes = concat(ftyp(), moov(video("hvc1"), audio()));
    state.upload = upload({ sizeBytes: file.bytes.length });
    const res = await verify();
    expect(res).toEqual({
      status: 200,
      json: { status: "REJECTED", reason: "UNSUPPORTED_VIDEO_CODEC" },
    });
    expect(events).toEqual([
      "r2:head",
      "r2:range",
      "cas:ASSEMBLED->REJECTED",
      "r2:abort",
      "r2:delete",
    ]);
  });

  it("aborts the session when a gate fails on the re-read, then releases R2 after commit", async () => {
    const row = gateRow();
    state.rows = [
      {
        ...row,
        appointment: {
          ...row.appointment,
          class: {
            id: "cls-1",
            classPlan: {
              ...plan,
              expertProfileId: "cp-other",
              collaborators: [],
            },
          },
        },
      },
    ];
    const res = await verify();
    expect(res).toEqual({
      status: 403,
      json: expect.objectContaining({ code: "FORBIDDEN" }),
    });
    expect(tx.recording.create).not.toHaveBeenCalled();
    expect(events.slice(events.indexOf("tx:end"))).toEqual([
      "tx:end",
      "r2:abort",
      "r2:delete",
    ]);
    expect(insideTx()).toContain("cas:ASSEMBLED->ABORTED");
  });
});

describe("verify under the appointment lock", () => {
  it("answers a second verify of the same upload with the first's success, creating nothing", async () => {
    state.statusOnTx = "DONE";
    const res = await verify();
    expect(res).toEqual({
      status: 200,
      json: { status: "DONE", recordingId: "r-1" },
    });
    expect(tx.recording.create).not.toHaveBeenCalled();
    expect(tx.meeting.create).not.toHaveBeenCalled();
    expect(announce).toHaveBeenCalled();
  });

  it("judges retention by the clock read after the lock, not before the probe", async () => {
    vi.useFakeTimers({ toNotFake: ["setTimeout", "clearTimeout"] });
    try {
      const t0 = Date.now();
      vi.setSystemTime(t0);
      // An org cap of 7 days from the start puts the deadline one minute after t0.
      const start = new Date(t0 - 7 * 24 * 60 * 60 * 1000 + 60_000);
      const row = gateRow({
        startsAt: start,
        endsAt: new Date(start.getTime() + 30 * 60 * 1000),
      });
      state.rows = [
        {
          ...row,
          appointment: {
            ...row.appointment,
            organization: { streamRecordingRetentionDays: 7 },
          },
        },
      ];
      whileLocking.run = () => vi.setSystemTime(t0 + 2 * 60_000);
      const res = await verify();
      expect(res).toEqual({
        status: 409,
        json: expect.objectContaining({ code: "RECORDING_RETENTION_PASSED" }),
      });
      expect(tx.recording.create).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("adopts the Meeting a room insert committed first, inside the same transaction", async () => {
    tx.meeting.create.mockImplementationOnce(async () => {
      unlessAborted();
      state.txAborted = true;
      throw Object.assign(new Error("dup"), { code: "P2002" });
    });
    tx.meeting.findUnique.mockImplementationOnce(async () => {
      unlessAborted();
      return { id: "m-room" };
    });
    const res = await verify();
    expect(res).toEqual({
      status: 200,
      json: { status: "DONE", recordingId: "r-1" },
    });
    expect(tx.recording.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ meetingId: "m-room" }),
    });
    expect(sql).toEqual([
      expect.stringMatching(/^SAVEPOINT /),
      expect.stringMatching(/^ROLLBACK TO SAVEPOINT /),
    ]);
  });

  it("refuses when the Meeting a room saved first is recording", async () => {
    tx.meeting.create.mockImplementationOnce(async () => {
      unlessAborted();
      state.txAborted = true;
      throw Object.assign(new Error("dup"), { code: "P2002" });
    });
    tx.meeting.findUnique.mockImplementationOnce(async () => {
      unlessAborted();
      return { id: "m-room", isRecording: true };
    });
    const res = await verify();
    expect(res).toEqual({
      status: 409,
      json: expect.objectContaining({ code: "RECORDING_IN_PROGRESS" }),
    });
    expect(tx.recording.create).not.toHaveBeenCalled();
    expect(insideTx()).toContain("cas:ASSEMBLED->ABORTED");
  });
});

describe("a refusal the sweep's verify settles tells the uploader", () => {
  const session: UploadSession = {
    id: "s-1",
    purpose: "SESSION_RECORDING",
    status: "ASSEMBLED",
    storageKey: "recordings/r-1/upload-s-1.mp4",
    r2UploadId: "u-1",
    sizeBytes: file.bytes.length,
    partSizeBytes: 16 * 1024 * 1024,
    originalName: "talk.mp4",
    occurrenceId: "occ-1",
    recordingId: "r-1",
    productAssetId: null,
    uploadedById: "host-1",
    rejectReason: null,
    contentFingerprint: null,
    expiresAt: new Date(Date.now() + 60_000),
    createdAt: created,
  };
  const anotherHost = () => {
    const row = gateRow();
    return {
      ...row,
      appointment: {
        ...row.appointment,
        class: {
          id: "cls-1",
          classPlan: {
            ...plan,
            expertProfileId: "cp-other",
            collaborators: [],
          },
        },
      },
    };
  };

  it("stages one bell and one email with the refusal's reason, in the transaction of the ABORTED settle", async () => {
    state.rows = [anotherHost()];
    expect(
      await verifyRecordingUpload(session, "host-1", { notifyUploader: true }),
    ).toEqual({ kind: "refused", code: "FORBIDDEN" });
    expect(insideTx()).toEqual([
      "tx:begin",
      "lock",
      "cas:ASSEMBLED->ABORTED",
      "bell",
      "email",
    ]);
    const reason =
      "You no longer host this session, so you can't add a recording to it.";
    expect(staged).toEqual([
      {
        kind: "bell",
        input: expect.objectContaining({
          recipients: ["host-1"],
          payload: expect.objectContaining({
            fileName: "talk.mp4",
            target: "your session on 28 Nov 2026, 2:30 pm",
            outcome: "rejected",
            reason,
          }),
          dedupeKey: "upload-closed:s-1",
        }),
      },
      {
        kind: "email",
        input: expect.objectContaining({
          userIds: ["host-1"],
          kind: "UPLOAD_REJECTED",
          reason,
        }),
      },
    ]);
  });

  it("tells the uploader when a room started recording before the settle", async () => {
    tx.meeting.create.mockImplementationOnce(async () => {
      unlessAborted();
      state.txAborted = true;
      throw Object.assign(new Error("dup"), { code: "P2002" });
    });
    tx.meeting.findUnique.mockImplementationOnce(async () => {
      unlessAborted();
      return { id: "m-room", isRecording: true };
    });
    expect(
      await verifyRecordingUpload(session, "host-1", { notifyUploader: true }),
    ).toEqual({ kind: "refused", code: "RECORDING_IN_PROGRESS" });
    const reason =
      "This session was being recorded at the time. Upload the file again once that recording has ended.";
    expect(staged).toEqual([
      {
        kind: "bell",
        input: expect.objectContaining({
          payload: expect.objectContaining({ outcome: "rejected", reason }),
        }),
      },
      { kind: "email", input: expect.objectContaining({ reason }) },
    ]);
  });

  it("the browser's own verify tells nobody: the page shows the refusal", async () => {
    state.rows = [anotherHost()];
    expect((await verify()).status).toBe(403);
    expect(staged).toEqual([]);
  });
});
