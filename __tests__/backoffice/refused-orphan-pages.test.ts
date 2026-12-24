/**
 * @vitest-environment node
 */

/**
 * Staff review of the recordings-bucket pages the sweep refused: the list
 * re-reads each refused page and shows only old, unnamed objects; the delete
 * re-checks every selected key before it goes; both routes sit behind
 * `recordings.read`. The R2 client, Prisma and the job checkpoint are mocked.
 */

import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

type Where = {
  storagePath?: { in: string[] };
  storageKey?: { in: string[] };
  id?: { in: string[] };
  status?: unknown;
};

const rows = vi.hoisted(() => ({
  recordingPaths: [] as string[],
  liveUploadKeys: [] as string[],
}));
const mockAudit = vi.hoisted(() => vi.fn());
const mockAuditSettle = vi.hoisted(() => vi.fn());
// The audit table: rows by id, the events in order, and a switch that fails the store.
const audit = vi.hoisted(() => ({
  rows: new Map<string, Record<string, unknown>>(),
  events: [] as string[],
  failCreate: false,
  failUpdate: false,
}));
vi.mock("@/lib/prisma", () => {
  const client = {
    // The ownership reads run in one read-only repeatable-read transaction.
    $executeRaw: async () => 0,
    $transaction: async (fn: (tx: unknown) => unknown) => fn(client),
    recording: {
      findMany: async ({ where }: { where: Where }) =>
        where.storagePath
          ? rows.recordingPaths
              .filter((p) => where.storagePath?.in.includes(p))
              .map((storagePath) => ({ storagePath }))
          : [],
    },
    multipartUpload: {
      findMany: async ({ where }: { where: Where }) =>
        rows.liveUploadKeys
          .filter((k) => where.storageKey?.in.includes(k))
          .map((storageKey) => ({ storageKey })),
    },
    opsActionLog: {
      create: async (args: { data: Record<string, unknown> }) => {
        mockAudit(args);
        if (audit.failCreate) throw new Error("audit store down");
        audit.rows.set(String(args.data.id), { ...args.data });
        audit.events.push(`log ${String(args.data.id)}`);
        return { id: args.data.id };
      },
      updateMany: async (args: {
        where: { id: string; after: { path: string[]; equals: string } };
        data: { after: Record<string, unknown> };
      }) => {
        mockAuditSettle(args);
        if (audit.failUpdate) throw new Error("audit store down");
        const row = audit.rows.get(args.where.id);
        const after = row?.after as Record<string, unknown> | undefined;
        if (
          !row ||
          after?.[args.where.after.path[0]] !== args.where.after.equals
        ) {
          return { count: 0 };
        }
        row.after = args.data.after;
        audit.events.push(`settle ${args.where.id}`);
        return { count: 1 };
      },
    },
  };
  return { __esModule: true, default: client };
});

const checkpoint = vi.hoisted(() => ({ saved: null as string | null }));
const mockReadCheckpoint = vi.hoisted(() =>
  vi.fn(async () => checkpoint.saved),
);
vi.mock("@/lib/cron/with-cron-lock", () => ({
  readJobCheckpoint: () => mockReadCheckpoint(),
  withCronLock: (_job: string, _opts: unknown, fn: () => unknown) => fn(),
}));

type Listed = { key: string; lastModified: Date | null };
const r2 = vi.hoisted(() => ({
  configured: true,
  pages: new Map<string, Listed[]>(),
  listErrors: new Set<string>(),
  list: vi.fn(),
  delete: vi.fn(async function (_o: { key: string; signal?: AbortSignal }) {
    return {
      success: true,
    };
  }),
}));
// Every R2 entry point is replaced; nothing here can reach a bucket.
vi.mock("@/lib/storage/r2-client", () => ({
  isR2Configured: () => r2.configured,
  listR2Keys: async (o: { startAfter?: string }) => {
    r2.list(o);
    const cursor = o.startAfter ?? "";
    if (r2.listErrors.has(cursor)) throw new Error("R2 timed out");
    const objects = r2.pages.get(cursor) ?? [];
    return { keys: objects.map((x) => x.key), truncated: false, objects };
  },
  deleteR2Object: (o: { key: string; signal?: AbortSignal }) => {
    audit.events.push(`delete ${o.key}`);
    return r2.delete(o);
  },
  abortR2MultipartUpload: vi.fn(),
  headR2Object: vi.fn(),
}));
vi.mock("@/lib/observability/report", () => ({
  reportSentryMessage: vi.fn(),
  reportSentryError: vi.fn(),
}));
vi.mock("@/lib/api/after-safe", () => ({ scheduleAfter: vi.fn() }));
vi.mock("@/lib/stream/recording-storage", () => ({
  deleteRecordingAssets: vi.fn(),
}));
vi.mock("@/lib/stream/recording-stream-delete", () => ({
  deleteStreamRecordingCopy: vi.fn(),
}));
vi.mock("@/lib/stream/recording-upload", () => ({
  verifyRecordingUpload: vi.fn(),
}));

// The real guard over a mocked session.
const mockSession = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth-session-lookup", () => ({
  lookupSession: async () => ({ kind: "found", session: mockSession() }),
}));
vi.mock("@/lib/observability/identity", () => ({
  setSentryIdentityFromSession: vi.fn(),
  setSentryOrgContext: vi.fn(),
}));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));

import {
  reportSentryError,
  reportSentryMessage,
} from "@/lib/observability/report";
import {
  GET,
  POST,
} from "@/app/api/admin/recordings/refused-orphan-pages/route";
import {
  deleteReviewedOrphans,
  listRefusedOrphanPages,
  REVIEW_PAGES_PER_REQUEST,
} from "@/lib/backoffice/refused-orphan-pages";

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date();
const ago = (ms: number) => new Date(NOW.getTime() - ms);
const key = vi.hoisted(() => (id: string) => `recordings/${id}/recording.mp4`);
const old = (id: string): Listed => ({
  key: key(id),
  lastModified: ago(3 * DAY),
});

const staff = {
  session: { id: "s1", userId: "u-staff" },
  user: { id: "u-staff", role: "STAFF", banned: false, twoFactorEnabled: true },
};
const admin = {
  session: { id: "s3", userId: "u-admin" },
  user: { id: "u-admin", role: "ADMIN", banned: false, twoFactorEnabled: true },
};
const learner = {
  session: { id: "s2", userId: "u-l" },
  user: { id: "u-l", role: "LEARNER", banned: false },
};

const saveCursors = (cursors: string[]) => {
  checkpoint.saved = JSON.stringify({
    due: null,
    lapsed: null,
    copies: null,
    orphans: null,
    refusedOrphanPages: cursors,
  });
};
const get = (query = "") =>
  GET(
    new NextRequest(
      `https://x.test/api/admin/recordings/refused-orphan-pages${query}`,
    ),
  );
const post = (body: unknown) =>
  POST(
    new NextRequest(
      "https://x.test/api/admin/recordings/refused-orphan-pages",
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    ),
    { params: Promise.resolve({}) },
  );

beforeAll(() => {
  // A test that reached the network would be a bug in the test.
  global.fetch = vi.fn(() => {
    throw new Error("network call in a unit test");
  });
});

beforeEach(() => {
  rows.recordingPaths = [];
  rows.liveUploadKeys = [];
  checkpoint.saved = null;
  r2.configured = true;
  r2.pages.clear();
  r2.listErrors.clear();
  r2.delete.mockImplementation(async function () {
    return { success: true };
  });
  audit.rows.clear();
  audit.events = [];
  audit.failCreate = false;
  audit.failUpdate = false;
  mockSession.mockReturnValue(staff);
});

describe("listRefusedOrphanPages", () => {
  it("returns nothing and calls R2 not at all when no page is refused", async () => {
    saveCursors([]);
    await expect(listRefusedOrphanPages({ offset: 0 }, NOW)).resolves.toEqual({
      state: "ready",
      total: 0,
      offset: 0,
      limit: REVIEW_PAGES_PER_REQUEST,
      pages: [],
    });
    checkpoint.saved = null;
    await expect(listRefusedOrphanPages({ offset: 0 }, NOW)).resolves.toEqual({
      state: "ready",
      total: 0,
      offset: 0,
      limit: REVIEW_PAGES_PER_REQUEST,
      pages: [],
    });
    expect(r2.list).not.toHaveBeenCalled();
  });

  it("returns only objects old enough and named by no row", async () => {
    saveCursors([""]);
    r2.pages.set("", [
      old("orphan"),
      old("kept"),
      old("uploading"),
      { key: key("young"), lastModified: ago(DAY) },
      { key: key("undated"), lastModified: null },
    ]);
    rows.recordingPaths = [key("kept")];
    rows.liveUploadKeys = [key("uploading")];

    const review = await listRefusedOrphanPages({ offset: 0 }, NOW);

    expect(review).toEqual({
      state: "ready",
      total: 1,
      offset: 0,
      limit: REVIEW_PAGES_PER_REQUEST,
      pages: [
        {
          cursor: "",
          listed: 5,
          named: 2,
          orphans: [
            {
              key: key("orphan"),
              lastModified: ago(3 * DAY).toISOString(),
              ageMs: 3 * DAY,
            },
          ],
        },
      ],
    });
    // The sweep's own listing: prefix, page size, no startAfter for the first page, a timeout.
    expect(r2.list).toHaveBeenCalledWith({
      prefix: "recordings/",
      maxKeys: 200,
      signal: expect.any(AbortSignal),
    });
  });

  it("re-lists a later page from its cursor", async () => {
    saveCursors([key("m")]);
    r2.pages.set(key("m"), [old("n")]);
    await listRefusedOrphanPages({ offset: 0 }, NOW);
    expect(r2.list).toHaveBeenCalledWith(
      expect.objectContaining({ startAfter: key("m") }),
    );
  });

  it(`re-lists at most ${REVIEW_PAGES_PER_REQUEST} pages a request, newest refusal first`, async () => {
    const cursors = ["a", "b", "c", "d", "e"].map(key);
    saveCursors(cursors);
    for (const c of cursors) r2.pages.set(c, [old(`after-${c}`)]);

    const first = await listRefusedOrphanPages({ offset: 0 }, NOW);
    expect(first.state === "ready" && first.total).toBe(5);
    expect(first.state === "ready" && first.pages.map((p) => p.cursor)).toEqual(
      [key("e"), key("d"), key("c")],
    );
    expect(r2.list).toHaveBeenCalledTimes(3);

    const rest = await listRefusedOrphanPages({ offset: 3 }, NOW);
    expect(rest.state === "ready" && rest.pages.map((p) => p.cursor)).toEqual([
      key("b"),
      key("a"),
    ]);
  });

  it("marks one page whose listing failed and still returns the others", async () => {
    saveCursors(["", key("m")]);
    r2.pages.set("", [old("first")]);
    r2.listErrors.add(key("m"));
    const review = await listRefusedOrphanPages({ offset: 0 }, NOW);
    expect(review.state === "ready" && review.pages).toEqual([
      { cursor: key("m"), error: "The bucket listing did not answer." },
      expect.objectContaining({ cursor: "", listed: 1 }),
    ]);
  });

  it("answers the not-configured state without reading the checkpoint or R2", async () => {
    r2.configured = false;
    saveCursors([""]);
    await expect(listRefusedOrphanPages({ offset: 0 }, NOW)).resolves.toEqual({
      state: "unconfigured",
    });
    expect(mockReadCheckpoint).not.toHaveBeenCalled();
    expect(r2.list).not.toHaveBeenCalled();
  });
});

describe("deleteReviewedOrphans", () => {
  const mockIntent = vi.fn(async (_detail: { requestedKeys: string[] }) => {});
  beforeEach(() => {
    mockIntent.mockImplementation(async () => {});
    saveCursors([""]);
    r2.pages.set("", [
      old("a"),
      old("b"),
      old("named-now"),
      { key: key("young"), lastModified: ago(DAY) },
    ]);
  });

  it("re-checks every key and deletes only those that still pass", async () => {
    rows.recordingPaths = [key("named-now")];
    const result = await deleteReviewedOrphans(
      {
        cursor: "",
        keys: [
          key("a"),
          key("b"),
          key("named-now"),
          "other/x.mp4",
          key("young"),
          key("gone"),
          key("a"),
        ],
      },
      mockIntent,
      NOW,
    );
    expect(mockIntent).toHaveBeenCalledTimes(1);
    expect(mockIntent).toHaveBeenCalledWith({
      requestedKeys: [key("a"), key("b")],
    });
    expect(mockIntent.mock.invocationCallOrder[0]).toBeLessThan(
      r2.delete.mock.invocationCallOrder[0],
    );
    expect(result).toEqual({
      deleted: [key("a"), key("b")],
      skipped: [
        { key: "other/x.mp4", reason: "OUTSIDE_PREFIX" },
        { key: key("gone"), reason: "NOT_LISTED" },
        { key: key("young"), reason: "TOO_YOUNG" },
        { key: key("named-now"), reason: "NAMED" },
      ],
      failed: [],
    });
    expect(r2.delete.mock.calls.map(([o]) => o.key).sort()).toEqual([
      key("a"),
      key("b"),
    ]);
    for (const [o] of r2.delete.mock.calls) {
      expect(o.signal).toBeInstanceOf(AbortSignal);
    }
    expect(reportSentryMessage).not.toHaveBeenCalled();
  });

  it("reports one failed delete without stopping the others, in one Sentry event", async () => {
    r2.delete.mockImplementation(async ({ key: k }) =>
      k === key("a") ? { success: false, error: "R2 503" } : { success: true },
    );
    const result = await deleteReviewedOrphans(
      { cursor: "", keys: [key("a"), key("b")] },
      mockIntent,
      NOW,
    );
    expect(result.deleted).toEqual([key("b")]);
    expect(result.failed).toEqual([{ key: key("a"), error: "R2 503" }]);
    expect(reportSentryMessage).toHaveBeenCalledTimes(1);
  });

  it("skips a key whose object was already gone at delete time instead of counting it deleted", async () => {
    r2.delete.mockImplementation(async ({ key: k }) =>
      k === key("a") ? { success: true, notFound: true } : { success: true },
    );
    const result = await deleteReviewedOrphans(
      { cursor: "", keys: [key("a"), key("b")] },
      mockIntent,
      NOW,
    );
    expect(result).toEqual({
      deleted: [key("b")],
      skipped: [{ key: key("a"), reason: "ALREADY_GONE" }],
      failed: [],
    });
    expect(reportSentryMessage).not.toHaveBeenCalled();
  });

  it("counts a delete that throws as failed and carries on", async () => {
    r2.delete.mockImplementation(async ({ key: k }) => {
      if (k === key("a")) throw new Error("aborted");
      return { success: true };
    });
    const result = await deleteReviewedOrphans(
      { cursor: "", keys: [key("a"), key("b")] },
      mockIntent,
      NOW,
    );
    expect(result.deleted).toEqual([key("b")]);
    expect(result.failed).toEqual([{ key: key("a"), error: "aborted" }]);
  });

  it("deletes nothing when the intent cannot be recorded", async () => {
    mockIntent.mockRejectedValueOnce(new Error("audit store down"));
    await expect(
      deleteReviewedOrphans(
        { cursor: "", keys: [key("a"), key("b")] },
        mockIntent,
        NOW,
      ),
    ).rejects.toThrow("audit store down");
    expect(r2.delete).not.toHaveBeenCalled();
  });

  it("records no intent when no selected key passes the re-check", async () => {
    const result = await deleteReviewedOrphans(
      { cursor: "", keys: [key("young")] },
      mockIntent,
      NOW,
    );
    expect(result.skipped).toEqual([
      { key: key("young"), reason: "TOO_YOUNG" },
    ]);
    expect(mockIntent).not.toHaveBeenCalled();
    expect(r2.delete).not.toHaveBeenCalled();
  });

  it("refuses a page the sweep no longer refuses, deleting nothing", async () => {
    saveCursors([key("other")]);
    await expect(
      deleteReviewedOrphans({ cursor: "", keys: [key("a")] }, mockIntent, NOW),
    ).rejects.toMatchObject({ code: "PAGE_NOT_REFUSED" });
    expect(r2.list).not.toHaveBeenCalled();
    expect(r2.delete).not.toHaveBeenCalled();
  });

  it("deletes nothing when the re-listing fails", async () => {
    r2.listErrors.add("");
    await expect(
      deleteReviewedOrphans({ cursor: "", keys: [key("a")] }, mockIntent, NOW),
    ).rejects.toMatchObject({ code: "LISTING_FAILED" });
    expect(r2.delete).not.toHaveBeenCalled();
  });
});

describe("the routes", () => {
  it("refuse a non-staff caller on both, before any checkpoint or R2 read", async () => {
    mockSession.mockReturnValue(learner);
    saveCursors([""]);
    r2.pages.set("", [old("a")]);
    expect((await get()).status).toBe(403);
    const res = await post({
      cursor: "",
      keys: [key("a")],
      reason: "Clearing old files",
    });
    expect(res.status).toBe(403);
    expect(mockReadCheckpoint).not.toHaveBeenCalled();
    expect(r2.list).not.toHaveBeenCalled();
    expect(r2.delete).not.toHaveBeenCalled();
    expect(mockAudit).not.toHaveBeenCalled();
  });

  it("lets staff list the files but refuses their delete, which is admin's", async () => {
    saveCursors([""]);
    r2.pages.set("", [old("a")]);
    const listed = await get();
    expect(listed.status).toBe(200);
    expect((await listed.json()).pages[0].orphans[0].key).toBe(key("a"));

    const res = await post({
      cursor: "",
      keys: [key("a")],
      reason: "Clearing old files",
    });
    expect(res.status).toBe(403);
    expect(r2.delete).not.toHaveBeenCalled();
    expect(mockAudit).not.toHaveBeenCalled();
  });

  it("GET answers the review for staff", async () => {
    saveCursors([""]);
    r2.pages.set("", [old("a")]);
    const res = await get("?offset=0");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.state).toBe("ready");
    expect(body.pages[0].orphans[0].key).toBe(key("a"));
  });

  it("GET refuses an offset that is not a count", async () => {
    expect((await get("?offset=-1")).status).toBe(400);
    expect(r2.list).not.toHaveBeenCalled();
  });

  it("answer storage-not-configured as a state, not a 500", async () => {
    mockSession.mockReturnValue(admin);
    r2.configured = false;
    const listed = await get();
    expect(listed.status).toBe(200);
    expect(await listed.json()).toEqual({ state: "unconfigured" });

    const res = await post({
      cursor: "",
      keys: [key("a")],
      reason: "Clearing old files",
    });
    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe("STORAGE_NOT_CONFIGURED");
    expect(r2.delete).not.toHaveBeenCalled();
  });

  it("POST records the intent before the first delete and settles that row with the outcome", async () => {
    mockSession.mockReturnValue(admin);
    saveCursors([""]);
    r2.pages.set("", [
      old("a"),
      old("b"),
      { key: key("young"), lastModified: ago(DAY) },
    ]);
    const res = await post({
      cursor: "",
      keys: [key("a"), key("b"), key("young")],
      reason: "Reviewed: abandoned uploads",
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual(
      expect.objectContaining({ deleted: 2, skipped: 1, failed: 0 }),
    );
    const id: string = body.opsActionId;

    expect(mockAudit).toHaveBeenCalledTimes(1);
    expect(mockAudit).toHaveBeenCalledWith({
      data: expect.objectContaining({
        id,
        actorUserId: "u-admin",
        actorRole: "ADMIN",
        surface: "systemJobs.manage",
        action: "recordingOrphans.delete",
        targetKind: "RecordingsBucketPage",
        targetId: "recordings/",
        reason: "Reviewed: abandoned uploads",
        after: { status: "REQUESTED", requestedKeys: [key("a"), key("b")] },
      }),
      select: { id: true },
    });
    expect(audit.events[0]).toBe(`log ${id}`);
    expect(audit.events.slice(1, 3).sort()).toEqual([
      `delete ${key("a")}`,
      `delete ${key("b")}`,
    ]);
    expect(audit.events[3]).toBe(`settle ${id}`);
    expect(audit.events).toHaveLength(4);
    expect(audit.rows.size).toBe(1);
    expect(audit.rows.get(id)?.after).toEqual({
      status: "SUCCEEDED",
      requestedKeys: [key("a"), key("b")],
      deleted: 2,
      skipped: 1,
      failed: 0,
      deletedKeys: [key("a"), key("b")],
      skippedKeys: [{ key: key("young"), reason: "TOO_YOUNG" }],
      failedKeys: [],
    });
  });

  it("POST deletes nothing and answers an error when the intent cannot be written", async () => {
    mockSession.mockReturnValue(admin);
    saveCursors([""]);
    r2.pages.set("", [old("a")]);
    audit.failCreate = true;
    const res = await post({
      cursor: "",
      keys: [key("a")],
      reason: "Reviewed: abandoned uploads",
    });
    expect(res.status).toBe(500);
    expect((await res.json()).code).toBe("FAILED");
    expect(r2.delete).not.toHaveBeenCalled();
    expect(mockAuditSettle).not.toHaveBeenCalled();
  });

  it("POST keeps the intent and settles an outcome naming what was deleted, skipped and failed when deletes fail", async () => {
    mockSession.mockReturnValue(admin);
    saveCursors([""]);
    r2.pages.set("", [
      old("a"),
      old("b"),
      { key: key("young"), lastModified: ago(DAY) },
    ]);
    r2.delete.mockImplementation(async ({ key: k }) =>
      k === key("b") ? { success: false, error: "R2 503" } : { success: true },
    );
    const res = await post({
      cursor: "",
      keys: [key("a"), key("b"), key("young")],
      reason: "Reviewed: abandoned uploads",
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(audit.rows.get(body.opsActionId)?.after).toEqual(
      expect.objectContaining({
        status: "SUCCEEDED",
        requestedKeys: [key("a"), key("b")],
        deletedKeys: [key("a")],
        skippedKeys: [{ key: key("young"), reason: "TOO_YOUNG" }],
        failedKeys: [{ key: key("b"), error: "R2 503" }],
      }),
    );
    // The caller gets the failed keys; the storage error text stays in the audit row and Sentry.
    expect(body).toMatchObject({ deleted: 1, skipped: 1, failed: 1 });
    expect(body.failedKeys).toEqual([key("b")]);
    expect(JSON.stringify(body)).not.toContain("R2 503");
  });

  it("POST records a key whose object was already gone as skipped, never as deleted", async () => {
    mockSession.mockReturnValue(admin);
    saveCursors([""]);
    r2.pages.set("", [old("a"), old("b")]);
    r2.delete.mockImplementation(async ({ key: k }) =>
      k === key("b") ? { success: true, notFound: true } : { success: true },
    );
    const res = await post({
      cursor: "",
      keys: [key("a"), key("b")],
      reason: "Reviewed: abandoned uploads",
    });
    const body = await res.json();
    expect(body).toMatchObject({ deleted: 1, skipped: 1, failed: 0 });
    expect(audit.rows.get(body.opsActionId)?.after).toEqual(
      expect.objectContaining({
        deletedKeys: [key("a")],
        skippedKeys: [{ key: key("b"), reason: "ALREADY_GONE" }],
      }),
    );
  });

  it("POST still answers the deletes and keeps the intent row when the outcome cannot be written", async () => {
    mockSession.mockReturnValue(admin);
    saveCursors([""]);
    r2.pages.set("", [old("a")]);
    audit.failUpdate = true;
    const res = await post({
      cursor: "",
      keys: [key("a")],
      reason: "Reviewed: abandoned uploads",
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ deleted: 1, skipped: 0, failed: 0 });
    const id: string = body.opsActionId;
    expect(r2.delete).toHaveBeenCalledTimes(1);
    expect(audit.rows.get(id)?.after).toEqual({
      status: "REQUESTED",
      requestedKeys: [key("a")],
    });
    expect(reportSentryError).toHaveBeenCalledTimes(1);
  });

  it("POST refuses more than one page's worth of keys", async () => {
    mockSession.mockReturnValue(admin);
    saveCursors([""]);
    const keys = Array.from({ length: 201 }, (_, i) => key(`k${i}`));
    const res = await post({ cursor: "", keys, reason: "Too many at once" });
    expect(res.status).toBe(400);
    expect(r2.delete).not.toHaveBeenCalled();
  });
});
