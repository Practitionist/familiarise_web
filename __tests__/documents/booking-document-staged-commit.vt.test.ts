/** @vitest-environment node */
/**
 * A booking document, version or expert reply is staged, never written to
 * `documents` by the browser; its commit checks the staged bytes, copies them
 * to a key minted at commit time and writes the row with that key, so no
 * refused, stale or failed commit can delete an object a row references.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as uploadUrlRoute } from "@/app/api/appointments/[appointmentId]/documents/upload-url/route";
import { POST as commitRoute } from "@/app/api/appointments/[appointmentId]/documents/route";
import { POST as reviewRoute } from "@/app/api/appointments/[appointmentId]/documents/[documentId]/review/route";
import { getSession } from "@/lib/auth-server";
import {
  ThreadSlotError,
  resolveDocumentThreadSlot,
} from "@/lib/documents/document-review";
import {
  EXE_BYTES,
  PDF_BYTES,
  claimCopies,
  claimsLeft,
  fakeStorage,
  matchesWhere,
} from "../fixtures/fake-object-storage";

type Row = Record<string, unknown> & { id: string; storagePath: string };
const mockRows: Row[] = vi.hoisted(() => []);
const mockHooks: {
  beforeTransaction: (() => Promise<void>) | null;
  failTransaction: boolean;
  /** The transaction keeps its writes and then throws, as a lost commit acknowledgement does. */
  failAfterCommit: boolean;
} = vi.hoisted(() => ({
  beforeTransaction: null,
  failTransaction: false,
  failAfterCommit: false,
}));
let mockNextId = vi.hoisted(() => 0);

function mockMatching(where: Record<string, unknown>): Row[] {
  return mockRows.filter((r) => matchesWhere(r, where));
}

vi.mock("@/lib/auth-server", () => ({ getSession: vi.fn() }));
vi.mock("@/lib/rate-limit", () => ({
  applyRateLimit: vi.fn(async () => null),
  documentReviewLimiter: {},
  documentUploadUrlLimiter: {},
  documentCommitLimiter: {},
}));
vi.mock("@/lib/documents/document-notify", () => ({
  stageDocumentAdded: vi.fn(async () => null),
  stageDocumentReviewOutcome: vi.fn(async () => null),
}));
vi.mock("@/lib/documents/document-review", async () => ({
  ...(await vi.importActual<typeof import("@/lib/documents/document-review")>(
    "@/lib/documents/document-review",
  )),
  checkDocumentThreadSlot: vi.fn(async function () {
    return { ok: true };
  }),
  resolveDocumentThreadSlot: vi.fn(async function (
    _tx: unknown,
    slot: { parentDocumentId: string | null },
  ) {
    return {
      rootDocumentId: slot.parentDocumentId,
      versionNo: slot.parentDocumentId ? 2 : 1,
    };
  }),
}));
vi.mock(
  "@/lib/supabase-storage-core",
  async () =>
    (
      await vi.importActual<typeof import("../fixtures/fake-object-storage")>(
        "../fixtures/fake-object-storage",
      )
    ).fakeStorageCore,
);
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("@/lib/observability/report", () => ({
  reportSentryError: vi.fn(),
}));
vi.mock("@/lib/prisma", () => {
  const DAY = 24 * 60 * 60 * 1000;
  const person = (id: string) => ({
    id: `p-${id}`,
    userId: id,
    user: { name: id, erasedAt: null },
  });
  const endsAt = new Date(Date.now() + 3 * DAY);
  const booking = {
    id: "apt-1",
    organizationId: null,
    organization: null,
    consultation: {
      status: "APPROVED",
      cancelledAt: null,
      updatedAt: new Date(),
      requestedBy: person("l"),
      consultationPlan: {
        title: "Mock interview",
        expertProfile: person("e"),
      },
    },
    mentorship: null,
    trial: null,
    occurrences: [{ startsAt: new Date(endsAt.getTime() - 3600_000), endsAt }],
    statusHistory: [],
  };
  const appointmentDocument = {
    findFirst: vi.fn(
      async ({ where }: { where: Record<string, unknown> }) =>
        mockMatching(where)[0] ?? null,
    ),
    count: vi.fn(
      async ({ where }: { where: Record<string, unknown> }) =>
        mockMatching(where).length,
    ),
    create: vi.fn(async ({ data }: { data: Row }) => {
      const row = {
        deletedAt: null,
        isStorageMissing: false,
        rootDocumentId: null,
        ...data,
        id: `doc-${++mockNextId}`,
      };
      mockRows.push(row);
      return row;
    }),
    // The review's guard filters on thread relations the in-memory rows do not model.
    updateMany: vi.fn(
      async ({
        where,
        data,
      }: {
        where: { id: string };
        data: Record<string, unknown>;
      }) => {
        const hit = mockRows.filter((r) => r.id === where.id);
        hit.forEach((r) => Object.assign(r, data));
        return { count: hit.length };
      },
    ),
  };
  const db: Record<string, unknown> = {
    appointment: { findFirst: vi.fn(async () => booking) },
    appointmentDocument,
    $executeRaw: vi.fn(async () => 1),
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => {
      await mockHooks.beforeTransaction?.();
      if (mockHooks.failTransaction) throw new Error("connection reset");
      const result = await fn(db);
      if (mockHooks.failAfterCommit) {
        mockHooks.failAfterCommit = false;
        throw new Error("Connection terminated unexpectedly");
      }
      return result;
    }),
  };
  return { __esModule: true, default: db };
});

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const params = { params: Promise.resolve({ appointmentId: "apt-1" }) };
const reviewParams = {
  params: Promise.resolve({ appointmentId: "apt-1", documentId: "doc-l" }),
};
const signedIn = (id: string) =>
  vi
    .mocked(getSession, { deep: true })
    .mockResolvedValue({ user: { id } } as never);
const json = (body: unknown) =>
  new Request("http://localhost/x", {
    method: "POST",
    body: JSON.stringify(body),
  });
const file = (storagePath: string, mimeType = "application/pdf") => ({
  storagePath,
  originalName: mimeType === "application/pdf" ? "cv.pdf" : "cv.png",
  mimeType,
  fileSize: PDF_BYTES.length,
});

async function upload(): Promise<string> {
  const res = await uploadUrlRoute(
    json({
      originalName: "cv.pdf",
      mimeType: "application/pdf",
      fileSize: PDF_BYTES.length,
    }),
    params,
  );
  const { storagePath } = (await res.json()) as { storagePath: string };
  fakeStorage.put("upload-staging", `documents/${storagePath}`, PDF_BYTES);
  return storagePath;
}
/** Signs in the expert, adds the learner document it replies to and stages a reply. */
async function uploadReply(): Promise<string> {
  signedIn("e");
  mockRows.push({
    id: "doc-l",
    appointmentId: "apt-1",
    storagePath: "appointments/apt-1/consultee-p-l/learner.pdf",
    uploadedByRole: "LEARNER",
    reviewStatus: "PENDING",
    versionNo: 1,
    rootDocumentId: null,
    deletedAt: null,
    isStorageMissing: false,
  });
  const res = await uploadUrlRoute(
    json({
      originalName: "cv.pdf",
      mimeType: "application/pdf",
      fileSize: PDF_BYTES.length,
      parentDocumentId: "doc-l",
    }),
    params,
  );
  const { storagePath } = (await res.json()) as { storagePath: string };
  fakeStorage.put("upload-staging", `documents/${storagePath}`, PDF_BYTES);
  return storagePath;
}
const commit = (grant: string, mimeType?: string) =>
  commitRoute(json(file(grant, mimeType)), params);
const reply = (grant: string, mimeType?: string) =>
  reviewRoute(json({ reply: file(grant, mimeType) }), reviewParams);
const staged = (grant: string) =>
  fakeStorage.has("upload-staging", `documents/${grant}`);
const rowsPointAtObjects = () =>
  mockRows
    .filter((r) => r.id !== "doc-l")
    .every((r) => fakeStorage.has("documents", r.storagePath));
const publishedFrom = (grant: string) =>
  new RegExp(`^${grant.slice(0, -".pdf".length)}\\.${UUID}\\.pdf$`);

beforeEach(() => {
  vi.clearAllMocks();
  fakeStorage.reset();
  mockRows.length = 0;
  mockNextId = 0;
  mockHooks.beforeTransaction = null;
  mockHooks.failTransaction = false;
  mockHooks.failAfterCommit = false;
  signedIn("l");
  vi.spyOn(globalThis, "fetch").mockImplementation(fakeStorage.fetch);
});
afterEach(() => vi.restoreAllMocks());

describe("learner commit", () => {
  it("signs the upload into upload-staging, never into documents", async () => {
    const grant = await upload();
    expect(grant).toMatch(
      new RegExp(`^appointments/apt-1/consultee-p-l/${UUID}\\.pdf$`),
    );
    expect(fakeStorage.calls).toEqual([
      `sign:upload-staging/documents/${grant}`,
    ]);
  });

  it("publishes the checked bytes under a fresh key and discards the staged object", async () => {
    const grant = await upload();
    expect((await commit(grant)).status).toBe(201);
    expect(mockRows[0]!.storagePath).toMatch(publishedFrom(grant));
    expect(fakeStorage.keys("documents")).toEqual([mockRows[0]!.storagePath]);
    expect(staged(grant)).toBe(false);
  });

  it("deletes a refused staged file from staging and publishes nothing", async () => {
    const grant = await upload();
    expect((await commit(grant, "image/png")).status).toBe(415);
    expect(staged(grant)).toBe(false);
    expect(fakeStorage.calls.some((c) => c.includes("->documents/"))).toBe(
      false,
    );
    expect(mockRows).toHaveLength(0);
  });

  it("valid first, then a stale type claim: the stale one replays and the row's object exists", async () => {
    const grant = await upload();
    expect((await commit(grant)).status).toBe(201);
    expect((await commit(grant, "image/png")).status).toBe(200);
    expect(mockRows).toHaveLength(1);
    expect(rowsPointAtObjects()).toBe(true);
  });

  it("stale first: the valid one finds no staged object and writes no row", async () => {
    const grant = await upload();
    expect((await commit(grant, "image/png")).status).toBe(415);
    expect((await commit(grant)).status).toBe(404);
    expect(mockRows).toHaveLength(0);
  });

  it("stale between the valid one's copy and its write: the row's object exists", async () => {
    const grant = await upload();
    let stale: Promise<Response> | null = null;
    mockHooks.beforeTransaction = async () => {
      mockHooks.beforeTransaction = null;
      stale = commit(grant, "image/png");
      await stale;
    };
    expect((await commit(grant)).status).toBe(201);
    expect((await stale!).status).toBe(415);
    expect(mockRows).toHaveLength(1);
    expect(rowsPointAtObjects()).toBe(true);
  });

  it("answers a replay of a committed grant with its row and no storage call", async () => {
    const grant = await upload();
    await commit(grant);
    fakeStorage.calls.length = 0;
    vi.mocked(globalThis.fetch, { deep: true }).mockClear();
    const res = await commit(grant);
    expect(res.status).toBe(200);
    expect((await res.json()).document.id).toBe(mockRows[0]!.id);
    expect(fakeStorage.calls).toEqual([]);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("recognises a document stored under the old single-uuid key by exact match", async () => {
    const grant = await upload();
    mockRows.push({
      id: "legacy",
      appointmentId: "apt-1",
      storagePath: grant,
      deletedAt: null,
      versionNo: 1,
      rootDocumentId: null,
    });
    fakeStorage.calls.length = 0;
    const res = await commit(grant);
    expect((await res.json()).document.id).toBe("legacy");
    expect(fakeStorage.calls).toEqual([]);
  });

  it("keeps the fresh copy and the staged object when the write's outcome is unknown", async () => {
    const grant = await upload();
    mockHooks.failTransaction = true;
    expect((await commit(grant)).status).toBe(500);
    expect(fakeStorage.keys("documents")).toHaveLength(1);
    expect(staged(grant)).toBe(true);
    mockHooks.failTransaction = false;
    expect((await commit(grant)).status).toBe(201);
    expect(rowsPointAtObjects()).toBe(true);
  });

  describe("a document removed by cleanup, then a replay of its grant", () => {
    async function commitThenPurge(): Promise<string> {
      const grant = await upload();
      await commit(grant);
      const row = mockRows.pop()!;
      fakeStorage.objects.delete(`documents/${row.storagePath}`);
      return grant;
    }

    it("is refused once the staged object is gone", async () => {
      const grant = await commitThenPurge();
      expect((await commit(grant)).status).toBe(404);
      expect(mockRows).toHaveLength(0);
    });

    it("publishes a new key while the staged object survives", async () => {
      const grant = await commitThenPurge();
      fakeStorage.put("upload-staging", `documents/${grant}`, PDF_BYTES);
      expect((await commit(grant)).status).toBe(201);
      expect(rowsPointAtObjects()).toBe(true);
    });
  });

  it("refuses a published key as a commit path before any storage call", async () => {
    const grant = await upload();
    await commit(grant);
    const key = mockRows[0]!.storagePath;
    mockRows.length = 0;
    fakeStorage.calls.length = 0;
    expect((await commit(key)).status).toBe(400);
    expect(fakeStorage.calls).toEqual([]);
  });
});

describe("expert reply through the review route", () => {
  const replies = () => mockRows.filter((r) => r.id !== "doc-l");

  it("signs into staging and publishes the reply under a fresh key", async () => {
    const grant = await uploadReply();
    expect(fakeStorage.calls).toEqual([
      `sign:upload-staging/documents/${grant}`,
    ]);
    expect((await reply(grant)).status).toBe(200);
    expect(replies()[0]!.storagePath).toMatch(publishedFrom(grant));
    expect(rowsPointAtObjects()).toBe(true);
    expect(staged(grant)).toBe(false);
  });

  it("deletes a refused staged reply from staging and publishes nothing", async () => {
    const grant = await uploadReply();
    expect((await reply(grant, "image/png")).status).toBe(415);
    expect(staged(grant)).toBe(false);
    expect(fakeStorage.calls.some((c) => c.includes("->documents/"))).toBe(
      false,
    );
    expect(replies()).toHaveLength(0);
  });

  it("answers a replay of a committed reply with no storage call", async () => {
    const grant = await uploadReply();
    await reply(grant);
    fakeStorage.calls.length = 0;
    const res = await reply(grant);
    expect(res.status).toBe(200);
    expect((await res.json()).reply.id).toBe(replies()[0]!.id);
    expect(fakeStorage.calls).toEqual([]);
    expect(replies()).toHaveLength(1);
  });

  it("stale between the valid reply's copy and its write: the reply's object exists", async () => {
    const grant = await uploadReply();
    let stale: Promise<Response> | null = null;
    mockHooks.beforeTransaction = async () => {
      mockHooks.beforeTransaction = null;
      stale = reply(grant, "image/png");
      await stale;
    };
    expect((await reply(grant)).status).toBe(200);
    expect((await stale!).status).toBe(415);
    expect(replies()).toHaveLength(1);
    expect(rowsPointAtObjects()).toBe(true);
  });

  it("keeps the fresh copy and the staged object when the write's outcome is unknown", async () => {
    const grant = await uploadReply();
    mockHooks.failTransaction = true;
    expect((await reply(grant)).status).toBe(500);
    expect(fakeStorage.keys("documents")).toHaveLength(1);
    expect(staged(grant)).toBe(true);
  });
});

describe.each([
  ["a learner commit", upload, commit, 201],
  ["an expert reply", uploadReply, reply, 200],
] as const)("the private claim of %s", (_label, stage, send, created) => {
  const written = () => mockRows.filter((r) => r.id !== "doc-l");

  it("publishes the checked bytes when the staged object is replaced between the check and the publish", async () => {
    const grant = await stage();
    fakeStorage.hooks.afterRead = () => {
      fakeStorage.hooks.afterRead = null;
      fakeStorage.objects.delete(`upload-staging/documents/${grant}`);
      fakeStorage.put("upload-staging", `documents/${grant}`, EXE_BYTES);
    };
    expect((await send(grant)).status).toBe(created);
    const [row] = written();
    expect(fakeStorage.objects.get(`documents/${row!.storagePath}`)).toEqual(
      PDF_BYTES,
    );
  });

  it("deletes the claim after a success", async () => {
    const grant = await stage();
    expect((await send(grant)).status).toBe(created);
    expect(claimCopies()).toHaveLength(1);
    expect(claimsLeft()).toEqual([]);
  });

  it("deletes the claim and the staged object after a refusal", async () => {
    const grant = await stage();
    expect((await send(grant, "image/png")).status).toBe(415);
    expect(claimCopies()).toHaveLength(1);
    expect(claimsLeft()).toEqual([]);
    expect(staged(grant)).toBe(false);
  });

  it("deletes the claim and keeps the staged object after a failed publish", async () => {
    const grant = await stage();
    fakeStorage.hooks.failCopy = (to) => to.startsWith("documents/");
    expect((await send(grant)).status).toBe(503);
    expect(claimCopies()).toHaveLength(1);
    expect(claimsLeft()).toEqual([]);
    expect(staged(grant)).toBe(true);
    expect(written()).toHaveLength(0);
  });

  it("answers a claim copy that cannot be made as an unavailable staged object", async () => {
    const grant = await stage();
    fakeStorage.hooks.failCopy = (to) => to.startsWith("upload-staging/");
    expect((await send(grant)).status).toBe(503);
    expect(staged(grant)).toBe(true);
    expect(fakeStorage.keys("documents")).toEqual([]);
  });

  it("refuses a claim key as a commit path before any storage call", async () => {
    const grant = await stage();
    fakeStorage.hooks.failCopy = (to) => to.startsWith("documents/");
    await send(grant);
    const [claim] = claimCopies();
    expect(claim).toBeDefined();
    const claimPath = claim!.slice("upload-staging/documents/".length);
    fakeStorage.put("upload-staging", `documents/${claimPath}`, PDF_BYTES);
    fakeStorage.hooks.failCopy = false;
    fakeStorage.calls.length = 0;
    expect((await send(claimPath)).status).toBe(400);
    expect(fakeStorage.calls).toEqual([]);
  });
});

describe.each([
  ["a learner commit", upload, commit],
  ["an expert reply", uploadReply, reply],
] as const)("a lost acknowledgement of %s", (_label, stage, send) => {
  const written = () => mockRows.filter((r) => r.id !== "doc-l");

  it("keeps the saved file and the staged object, and the retry answers success with the file", async () => {
    const grant = await stage();
    mockHooks.failAfterCommit = true;
    expect((await send(grant)).status).toBe(500);
    const [row] = written();
    expect(fakeStorage.has("documents", row!.storagePath)).toBe(true);
    expect(staged(grant)).toBe(true);
    const retry = await send(grant);
    expect(retry.status).toBe(200);
    const body = (await retry.json()) as {
      document?: { id: string };
      reply?: { id: string };
    };
    expect((body.reply ?? body.document)!.id).toBe(row!.id);
    expect(written()).toHaveLength(1);
    expect(rowsPointAtObjects()).toBe(true);
  });

  it("deletes the copy and the staged object when the write refuses inside its transaction", async () => {
    const grant = await stage();
    vi.mocked(resolveDocumentThreadSlot, { deep: true }).mockRejectedValueOnce(
      new ThreadSlotError("VERSION_LIMIT_REACHED"),
    );
    expect((await send(grant)).status).toBe(409);
    expect(written()).toHaveLength(0);
    expect(fakeStorage.keys("documents")).toEqual([]);
    expect(staged(grant)).toBe(false);
  });
});
