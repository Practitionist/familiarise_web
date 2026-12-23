/**
 * @vitest-environment node
 */

/**
 * A verification upload is staged, never written to `documents` by the
 * browser; the commit checks the staged bytes, copies them to a key minted at
 * commit time and writes the row with that key, so no refused, stale or late
 * commit can delete an object a row references.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  EXE_BYTES,
  PDF_BYTES,
  claimCopies,
  claimsLeft,
  fakeStorage,
} from "../fixtures/fake-object-storage";

vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("@/lib/observability/report", () => ({
  reportSentryError: vi.fn(),
}));
const mockGetSession = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth-server", () => ({
  getSession: () => mockGetSession(),
}));
vi.mock("@/lib/rate-limit", () => ({
  applyRateLimit: vi.fn(async () => null),
  documentUploadLimiter: {},
  documentCommitLimiter: {},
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
// The verification sweep runs against the same rows and storage.
vi.mock("@/lib/cron/with-cron-lock", () => ({
  withCronLock: (_job: string, _opts: unknown, run: () => unknown) => run(),
}));
vi.mock("@/lib/email", () => ({
  attemptOnboardingEmail: vi.fn(),
  stageVerificationDecidedEmail: vi.fn(),
}));
vi.mock("@/lib/novu", () => ({
  attemptTrigger: vi.fn(),
  notifyVerificationStatusChanged: vi.fn(),
}));

type Row = Record<string, unknown> & { id: string; storagePath: string };
const mockRows: Row[] = vi.hoisted(() => []);
const mockHooks: {
  beforeTransaction: (() => Promise<void>) | null;
  failTransaction: boolean;
  erased: boolean;
  /** The transaction keeps its writes and then throws, as a lost commit acknowledgement does. */
  failAfterCommit: boolean;
} = vi.hoisted(() => ({
  beforeTransaction: null,
  failTransaction: false,
  erased: false,
  failAfterCommit: false,
}));
let mockNextId = vi.hoisted(() => 0);
vi.mock("@/lib/prisma", async () => {
  const { matchesWhere: match } = await vi.importActual<
    typeof import("../fixtures/fake-object-storage")
  >("../fixtures/fake-object-storage");
  const table = {
    findMany: vi.fn(
      async ({
        where,
        take,
      }: {
        where: Record<string, unknown>;
        take: number;
      }) => mockRows.filter((r) => match(r, where)).slice(0, take),
    ),
    deleteMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
      const hit = mockRows.filter((r) => match(r, where));
      for (const row of hit) mockRows.splice(mockRows.indexOf(row), 1);
      return { count: hit.length };
    }),
    findFirst: vi.fn(
      async ({ where }: { where: Record<string, unknown> }) =>
        mockRows.find((r) => match(r, where)) ?? null,
    ),
    aggregate: vi.fn(async function () {
      return {
        _sum: {
          fileSize: mockRows.reduce((n, r) => n + Number(r.fileSize ?? 0), 0),
        },
      };
    }),
    count: vi.fn(
      async ({ where }: { where: Record<string, unknown> }) =>
        mockRows.filter((r) => match(r, where)).length,
    ),
    create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
      const row = { id: `doc_${++mockNextId}`, ...data } as Row;
      mockRows.push(row);
      return row;
    }),
    update: vi.fn(
      async ({
        where,
        data,
      }: {
        where: { id: string };
        data: Record<string, unknown>;
      }) => {
        const row = mockRows.find((r) => r.id === where.id)!;
        Object.assign(row, data);
        return row;
      },
    ),
  };
  const db: Record<string, unknown> = {
    expertProfile: {
      findUnique: vi.fn(async function () {
        return { id: "cp1" };
      }),
    },
    expertProfileVerification: { findMany: vi.fn(async () => []) },
    profileVerificationDocument: table,
    blogSubmission: { findMany: vi.fn(async () => []) },
    blogSubmissionFile: { findMany: vi.fn(async () => []) },
    user: {
      findUnique: vi.fn(async function () {
        return {
          erasedAt: mockHooks.erased ? new Date(0) : null,
        };
      }),
    },
    // The uploader's share lock finds a live user.
    $queryRaw: vi.fn(async () => [{ id: "u1" }]),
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

import { POST as uploadUrl } from "@/app/api/verification/documents/upload-url/route";
import { POST as commitRoute } from "@/app/api/verification/documents/commit/route";
import { sweepVerification } from "@/scripts/cleanup/sweep-verification";

const MB = 1024 * 1024;
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const post = (handler: (r: Request) => Promise<Response>, body: unknown) =>
  handler(
    new Request("http://x.test/api/verification/documents", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  );
const declared = {
  originalName: "degree.pdf",
  mimeType: "application/pdf",
  onboarding: true,
};

/** Signs an upload and puts `bytes` where the signed URL points; returns the grant path. */
async function upload(bytes: Uint8Array = PDF_BYTES): Promise<string> {
  const res = await post(uploadUrl, { ...declared, fileSize: bytes.length });
  const { storagePath } = (await res.json()) as { storagePath: string };
  fakeStorage.put("upload-staging", `documents/${storagePath}`, bytes);
  return storagePath;
}
const commit = (storagePath: string, mimeType = "application/pdf") =>
  post(commitRoute, { ...declared, mimeType, storagePath });

/** Every row names an object that exists. */
function rowsPointAtObjects(): boolean {
  return mockRows.every((r) => fakeStorage.has("documents", r.storagePath));
}

beforeEach(() => {
  vi.clearAllMocks();
  fakeStorage.reset();
  mockRows.length = 0;
  mockHooks.beforeTransaction = null;
  mockHooks.failTransaction = false;
  mockHooks.erased = false;
  mockHooks.failAfterCommit = false;
  mockGetSession.mockResolvedValue({
    user: { id: "u1", role: "CONSULTANT", onboardingCompleted: false },
  });
  vi.spyOn(globalThis, "fetch").mockImplementation(fakeStorage.fetch);
});
afterEach(() => vi.restoreAllMocks());

it("signs the upload into upload-staging, never into documents", async () => {
  const res = await post(uploadUrl, { ...declared, fileSize: MB });
  const { storagePath } = (await res.json()) as { storagePath: string };
  expect(storagePath).toMatch(new RegExp(`^verification/u1/${UUID}\\.pdf$`));
  expect(fakeStorage.calls).toEqual([
    `sign:upload-staging/documents/${storagePath}`,
  ]);
});

it("publishes the checked bytes under a fresh key and discards the staged object", async () => {
  const grant = await upload();
  const res = await commit(grant);
  expect(res.status).toBe(200);
  const key = mockRows[0]!.storagePath;
  expect(key).toMatch(
    new RegExp(`^${grant.slice(0, -".pdf".length)}\\.${UUID}\\.pdf$`),
  );
  expect(fakeStorage.has("documents", key)).toBe(true);
  expect(fakeStorage.has("upload-staging", `documents/${grant}`)).toBe(false);
  expect(fakeStorage.keys("documents")).toEqual([key]);
});

it("deletes a refused staged file from staging and publishes nothing", async () => {
  const grant = await upload();
  const res = await commit(grant, "image/png");
  expect(res.status).toBe(400);
  expect(fakeStorage.has("upload-staging", `documents/${grant}`)).toBe(false);
  expect(fakeStorage.calls.some((c) => c.includes("->documents/"))).toBe(false);
  expect(fakeStorage.keys("documents")).toEqual([]);
  expect(mockRows).toHaveLength(0);
});

describe("two commits of one grant, one claiming a stale type", () => {
  it("valid first: the stale one replays the row, which names an object that exists", async () => {
    const grant = await upload();
    expect((await commit(grant)).status).toBe(200);
    expect((await commit(grant, "image/png")).status).toBe(200);
    expect(mockRows).toHaveLength(1);
    expect(rowsPointAtObjects()).toBe(true);
  });

  it("stale first: the valid one is refused for want of a staged object, and no row is written", async () => {
    const grant = await upload();
    expect((await commit(grant, "image/png")).status).toBe(400);
    expect((await commit(grant)).status).toBe(404);
    expect(mockRows).toHaveLength(0);
    expect(fakeStorage.keys("documents")).toEqual([]);
  });

  it("stale between the valid one's copy and its write: the valid row names an object that exists", async () => {
    const grant = await upload();
    let stale: Promise<Response> | null = null;
    mockHooks.beforeTransaction = async () => {
      mockHooks.beforeTransaction = null;
      stale = commit(grant, "image/png");
      await stale;
    };
    expect((await commit(grant)).status).toBe(200);
    expect((await stale!).status).toBe(400);
    expect(mockRows).toHaveLength(1);
    expect(rowsPointAtObjects()).toBe(true);
  });
});

it("answers a replay of a committed grant with its row and no storage call", async () => {
  const grant = await upload();
  await commit(grant);
  const first = mockRows[0]!;
  fakeStorage.calls.length = 0;
  vi.mocked(globalThis.fetch, { deep: true }).mockClear();
  const res = await commit(grant);
  expect(res.status).toBe(200);
  expect((await res.json()).data).toMatchObject({
    id: first.id,
    storagePath: first.storagePath,
  });
  expect(fakeStorage.calls).toEqual([]);
  expect(globalThis.fetch).not.toHaveBeenCalled();
  expect(mockRows).toHaveLength(1);
});

it("recognises a row stored under the old single-uuid key by exact match", async () => {
  const grant = await upload();
  mockRows.push({
    id: "legacy",
    uploadedByUserId: "u1",
    storagePath: grant,
    fileSize: 8,
  });
  fakeStorage.calls.length = 0;
  const res = await commit(grant);
  expect((await res.json()).data.id).toBe("legacy");
  expect(fakeStorage.calls).toEqual([]);
});

it("keeps the fresh copy and the staged object when the write's outcome is unknown", async () => {
  const grant = await upload();
  mockHooks.failTransaction = true;
  expect((await commit(grant)).status).toBe(500);
  expect(fakeStorage.keys("documents")).toHaveLength(1);
  expect(fakeStorage.has("upload-staging", `documents/${grant}`)).toBe(true);
  mockHooks.failTransaction = false;
  expect((await commit(grant)).status).toBe(200);
  expect(rowsPointAtObjects()).toBe(true);
});

it("deletes the fresh copy and the staged object when the quota recheck refuses", async () => {
  const grant = await upload();
  mockRows.push({
    id: "big",
    uploadedByUserId: "u1",
    verificationId: "v1",
    storagePath: "verification/u1/other.pdf",
    fileSize: 40 * MB,
  });
  const res = await commit(grant);
  expect(await res.json()).toMatchObject({ code: "QUOTA_EXCEEDED" });
  expect(fakeStorage.keys("documents")).toEqual([]);
  expect(fakeStorage.has("upload-staging", `documents/${grant}`)).toBe(false);
});

it("answers both overlapping commits of one grant for the last free slot with the saved row", async () => {
  for (let i = 0; i < 4; i++) {
    mockRows.push({
      id: `open_${i}`,
      uploadedByUserId: "u1",
      verificationId: null,
      storagePath: `verification/u1/open-${i}.pdf`,
      fileSize: 8,
    });
  }
  const grant = await upload();
  let second: Promise<Response> | null = null;
  mockHooks.beforeTransaction = async () => {
    mockHooks.beforeTransaction = null;
    second = commit(grant);
    await second;
  };
  const first = await commit(grant);
  const secondRes = await second!;
  expect(secondRes.status).toBe(200);
  expect(first.status).toBe(200);
  const saved = mockRows.filter((r) =>
    r.storagePath.startsWith(grant.slice(0, -".pdf".length)),
  );
  expect(saved).toHaveLength(1);
  expect((await first.json()).data.id).toBe(saved[0]!.id);
  expect((await secondRes.json()).data.id).toBe(saved[0]!.id);
  expect(fakeStorage.keys("documents")).toEqual([saved[0]!.storagePath]);
});

describe("a row removed by cleanup, then a replay of its grant", () => {
  async function commitThenRemove(): Promise<string> {
    const grant = await upload();
    await commit(grant);
    const row = mockRows.pop()!;
    fakeStorage.objects.delete(`documents/${row.storagePath}`);
    return grant;
  }

  it("is refused once the staged object is gone", async () => {
    const grant = await commitThenRemove();
    expect((await commit(grant)).status).toBe(404);
    expect(mockRows).toHaveLength(0);
  });

  it("publishes a new key while the staged object survives", async () => {
    const grant = await commitThenRemove();
    fakeStorage.put("upload-staging", `documents/${grant}`, PDF_BYTES);
    expect((await commit(grant)).status).toBe(200);
    expect(mockRows).toHaveLength(1);
    expect(rowsPointAtObjects()).toBe(true);
  });
});

describe("the verification sweep removes a row, then a replay of its grant", () => {
  /** Commits a grant, ages its unlinked row past the window and runs the sweep. */
  async function commitThenSweep(): Promise<{ grant: string; swept: string }> {
    const grant = await upload();
    await commit(grant);
    const swept = mockRows[0]!.storagePath;
    mockRows[0]!.uploadedAt = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    const result = await sweepVerification(new Date());
    expect(result).toMatchObject({ unlinkedDeleted: 1, objectsNotDeleted: 0 });
    expect(mockRows).toEqual([]);
    expect(fakeStorage.has("documents", swept)).toBe(false);
    return { grant, swept };
  }

  it("is refused once the staged object is gone, and no row names the swept key", async () => {
    const { grant, swept } = await commitThenSweep();
    expect((await commit(grant)).status).toBe(404);
    expect(mockRows).toEqual([]);
    expect(fakeStorage.has("documents", swept)).toBe(false);
  });

  it("publishes a new key while the staged object survives; the swept key is never named again", async () => {
    const { grant, swept } = await commitThenSweep();
    fakeStorage.put("upload-staging", `documents/${grant}`, PDF_BYTES);
    expect((await commit(grant)).status).toBe(200);
    expect(mockRows).toHaveLength(1);
    expect(mockRows[0]!.storagePath).not.toBe(swept);
    expect(
      mockRows[0]!.storagePath.startsWith(grant.slice(0, -"pdf".length)),
    ).toBe(true);
    expect(rowsPointAtObjects()).toBe(true);
    // A replay of the swept key itself is not a grant key: refused before any storage call.
    fakeStorage.calls.length = 0;
    expect((await commit(swept)).status).toBe(400);
    expect(fakeStorage.calls).toEqual([]);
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

it("a late staged upload for an uploader erased since the grant: the commit is refused and removes it, publishing nothing", async () => {
  const grant = await upload();
  // The uploader is erased after the grant; the PUT lands later, in staging only.
  mockHooks.erased = true;
  fakeStorage.calls.length = 0;
  const res = await commit(grant);
  expect(res.status).toBe(403);
  expect(mockRows).toEqual([]);
  expect(fakeStorage.calls).toEqual([
    `remove:upload-staging/documents/${grant}`,
  ]);
  expect(fakeStorage.has("upload-staging", `documents/${grant}`)).toBe(false);
});

describe("the private claim", () => {
  const staged = (grant: string) =>
    fakeStorage.has("upload-staging", `documents/${grant}`);

  it("publishes the checked bytes when the staged object is replaced between the check and the publish", async () => {
    const grant = await upload();
    fakeStorage.hooks.afterRead = () => {
      fakeStorage.hooks.afterRead = null;
      fakeStorage.objects.delete(`upload-staging/documents/${grant}`);
      fakeStorage.put("upload-staging", `documents/${grant}`, EXE_BYTES);
    };
    expect((await commit(grant)).status).toBe(200);
    expect(
      fakeStorage.objects.get(`documents/${mockRows[0]!.storagePath}`),
    ).toEqual(PDF_BYTES);
  });

  it("deletes the claim after a success", async () => {
    const grant = await upload();
    expect((await commit(grant)).status).toBe(200);
    expect(claimCopies()).toHaveLength(1);
    expect(claimsLeft()).toEqual([]);
  });

  it("deletes the claim and the staged object after a refusal", async () => {
    const grant = await upload();
    expect((await commit(grant, "image/png")).status).toBe(400);
    expect(claimCopies()).toHaveLength(1);
    expect(claimsLeft()).toEqual([]);
    expect(staged(grant)).toBe(false);
  });

  it("deletes the claim and keeps the staged object after a failed publish", async () => {
    const grant = await upload();
    fakeStorage.hooks.failCopy = (to) => to.startsWith("documents/");
    expect((await commit(grant)).status).toBe(503);
    expect(claimCopies()).toHaveLength(1);
    expect(claimsLeft()).toEqual([]);
    expect(staged(grant)).toBe(true);
    expect(mockRows).toHaveLength(0);
  });

  it("answers a claim copy that cannot be made as an unavailable staged object", async () => {
    const grant = await upload();
    fakeStorage.hooks.failCopy = (to) => to.startsWith("upload-staging/");
    expect((await commit(grant)).status).toBe(503);
    expect(staged(grant)).toBe(true);
    expect(fakeStorage.keys("documents")).toEqual([]);
  });

  it("refuses a claim key as a commit path before any storage call", async () => {
    const grant = await upload();
    fakeStorage.hooks.failCopy = (to) => to.startsWith("documents/");
    await commit(grant);
    const [claim] = claimCopies();
    expect(claim).toBeDefined();
    const claimPath = claim!.slice("upload-staging/documents/".length);
    fakeStorage.put("upload-staging", `documents/${claimPath}`, PDF_BYTES);
    fakeStorage.hooks.failCopy = false;
    fakeStorage.calls.length = 0;
    expect((await commit(claimPath)).status).toBe(400);
    expect(fakeStorage.calls).toEqual([]);
  });
});

describe("a lost acknowledgement", () => {
  it("keeps the saved file and the staged object, and the retry answers success with the file", async () => {
    const grant = await upload();
    mockHooks.failAfterCommit = true;
    expect((await commit(grant)).status).toBe(500);
    const [row] = mockRows;
    expect(fakeStorage.has("documents", row!.storagePath)).toBe(true);
    expect(fakeStorage.has("upload-staging", `documents/${grant}`)).toBe(true);
    const retry = await commit(grant);
    expect(retry.status).toBe(200);
    expect((await retry.json()).data.id).toBe(row!.id);
    expect(mockRows).toHaveLength(1);
    expect(rowsPointAtObjects()).toBe(true);
  });
});
