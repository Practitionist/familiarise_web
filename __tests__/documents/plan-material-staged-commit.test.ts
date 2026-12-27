/** @vitest-environment node */
/**
 * A plan material is staged, never written to `documents` by the browser; a
 * create or a replace checks the staged bytes, copies them to a key minted at
 * commit time and points the row at that key, and a replace deletes the
 * previous key only after its swap is won.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  handleDeleteMaterial,
  handleMaterialUploadUrl,
  handleReplaceMaterial,
  handleUploadMaterial,
  type PlanMaterialsConfig,
} from "@/app/api/plans/shared/materials-handler";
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
const mockLog: string[] = vi.hoisted(() => []);
const mockHooks: {
  beforeTransaction: (() => Promise<void>) | null;
  failTransaction: boolean;
  erasedAtStart: boolean;
  /** The transaction keeps its writes and then throws, as a lost commit acknowledgement does. */
  failAfterCommit: boolean;
} = vi.hoisted(() => ({
  beforeTransaction: null,
  failTransaction: false,
  erasedAtStart: false,
  failAfterCommit: false,
}));

function mockFind(where: Record<string, unknown>): Row | null {
  return mockRows.find((r) => matchesWhere(r, where)) ?? null;
}
function mockById(id: string): Row | null {
  return mockRows.find((r) => r.id === id) ?? null;
}

vi.mock("@/lib/prisma", () => {
  const plan = {
    id: "plan-1",
    expertProfile: { id: "expert-profile", userId: "expert" },
    organizationId: null,
  };
  const planMaterial = {
    findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) =>
      mockFind(where),
    ),
    findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
      const row = mockById(where.id);
      return row
        ? {
            storagePath: row.storagePath,
            originalName: row.originalName,
            consultationPlan: plan,
            mentorshipPlan: null,
            webinarPlan: null,
            classPlan: null,
          }
        : null;
    }),
    findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => {
      const row = mockById(where.id);
      if (!row) throw new Error("not found");
      return row;
    }),
    count: vi.fn(
      async ({ where }: { where: Record<string, unknown> }) =>
        mockRows.filter((r) => matchesWhere(r, where)).length,
    ),
    aggregate: vi.fn(async function () {
      return { _max: { order: mockRows.length - 1 } };
    }),
    create: vi.fn(async ({ data }: { data: Row }) => {
      mockLog.push("create");
      mockRows.push({ ...data });
      return data;
    }),
    updateMany: vi.fn(
      async ({
        where,
        data,
      }: {
        where: Record<string, unknown>;
        data: Record<string, unknown>;
      }) => {
        mockLog.push("swap");
        const hit = mockRows.filter((r) => matchesWhere(r, where));
        hit.forEach((r) => Object.assign(r, data));
        return { count: hit.length };
      },
    ),
    delete: vi.fn(async ({ where }: { where: { id: string } }) => {
      const i = mockRows.findIndex((r) => r.id === where.id);
      return mockRows.splice(i, 1)[0];
    }),
  };
  const db: Record<string, unknown> = {
    consultationPlan: { findFirst: vi.fn(async () => plan) },
    planMaterial,
    $executeRaw: vi.fn(async () => 1),
    user: {
      findUnique: vi.fn(async function () {
        return {
          erasedAt: mockHooks.erasedAtStart ? new Date(0) : null,
        };
      }),
    },
    // The committer's share lock finds a live user.
    $queryRaw: vi.fn(async () => [{ id: "expert" }]),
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
vi.mock("@/lib/auth-server", () => ({
  getSession: vi.fn(async function () {
    return { user: { id: "expert" } };
  }),
}));
vi.mock("@/lib/auth-helpers", () => ({
  requireOrgAccess: vi.fn(async () => {
    throw new Error("Unexpected org access");
  }),
}));
vi.mock("@/lib/rate-limit", () => ({
  applyRateLimit: vi.fn(async () => null),
  documentCommitLimiter: {},
  documentUploadLimiter: {},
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
vi.mock("@/lib/supabase", () => ({
  deletePlanMaterial: async (path: string) =>
    (
      await vi.importActual<typeof import("../fixtures/fake-object-storage")>(
        "../fixtures/fake-object-storage",
      )
    ).fakeStorageCore.deleteAsset("documents", path),
}));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("@/lib/observability/report", () => ({
  reportSentryError: vi.fn(),
}));

const config: PlanMaterialsConfig = {
  planType: "consultation",
  planIdField: "consultationPlanId",
  planModel: "consultationPlan",
};
const FOLDER = "plans/consultation-plans/plan-1";
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const file = (storagePath: string, mimeType = "application/pdf") => ({
  storagePath,
  originalName: mimeType === "application/pdf" ? "Handout.pdf" : "Handout.png",
  mimeType,
  fileSize: PDF_BYTES.length,
});
const json = (method: string, body: unknown) =>
  new Request("http://localhost/api/plans/materials", {
    method,
    body: JSON.stringify(body),
  });

async function upload(): Promise<string> {
  const res = await handleMaterialUploadUrl(
    json("POST", {
      originalName: "Handout.pdf",
      mimeType: "application/pdf",
      fileSize: PDF_BYTES.length,
    }),
    "plan-1",
    config,
  );
  const { storagePath } = (await res.json()) as { storagePath: string };
  fakeStorage.put("upload-staging", `documents/${storagePath}`, PDF_BYTES);
  return storagePath;
}
const create = (grant: string, mimeType?: string) =>
  handleUploadMaterial(json("POST", file(grant, mimeType)), "plan-1", config);
const replace = (id: string, grant: string, mimeType?: string) =>
  handleReplaceMaterial(json("PUT", file(grant, mimeType)), id);
const staged = (grant: string) =>
  fakeStorage.has("upload-staging", `documents/${grant}`);
const rowsPointAtObjects = () =>
  mockRows.every((r) => fakeStorage.has("documents", r.storagePath));

/** A committed material whose object exists, as a create would leave it. */
async function committed(): Promise<Row> {
  const grant = await upload();
  await create(grant);
  return mockRows.at(-1)!;
}

beforeEach(() => {
  vi.clearAllMocks();
  fakeStorage.reset();
  mockRows.length = 0;
  mockLog.length = 0;
  mockHooks.beforeTransaction = null;
  mockHooks.failTransaction = false;
  mockHooks.erasedAtStart = false;
  mockHooks.failAfterCommit = false;
  vi.spyOn(globalThis, "fetch").mockImplementation(fakeStorage.fetch);
});
afterEach(() => vi.restoreAllMocks());

it("signs the upload into upload-staging, never into documents", async () => {
  const grant = await upload();
  expect(grant).toMatch(new RegExp(`^${FOLDER}/${UUID}\\.pdf$`));
  expect(fakeStorage.calls).toEqual([`sign:upload-staging/documents/${grant}`]);
});

describe("create", () => {
  it("publishes the checked bytes under a fresh key and discards the staged object", async () => {
    const grant = await upload();
    expect((await create(grant)).status).toBe(201);
    const key = mockRows[0]!.storagePath;
    expect(key).toMatch(
      new RegExp(`^${grant.slice(0, -".pdf".length)}\\.${UUID}\\.pdf$`),
    );
    expect(fakeStorage.keys("documents")).toEqual([key]);
    expect(staged(grant)).toBe(false);
  });

  it("deletes a refused staged file from staging and publishes nothing", async () => {
    const grant = await upload();
    expect((await create(grant, "image/png")).status).toBe(415);
    expect(staged(grant)).toBe(false);
    expect(fakeStorage.calls.some((c) => c.includes("->documents/"))).toBe(
      false,
    );
    expect(mockRows).toHaveLength(0);
  });

  it("valid first, then a stale type claim: the stale one replays and the row's object exists", async () => {
    const grant = await upload();
    expect((await create(grant)).status).toBe(201);
    expect((await create(grant, "image/png")).status).toBe(200);
    expect(mockRows).toHaveLength(1);
    expect(rowsPointAtObjects()).toBe(true);
  });

  it("stale first: the valid one finds no staged object and writes no row", async () => {
    const grant = await upload();
    expect((await create(grant, "image/png")).status).toBe(415);
    expect((await create(grant)).status).toBe(404);
    expect(mockRows).toHaveLength(0);
  });

  it("stale between the valid one's copy and its write: the row's object exists", async () => {
    const grant = await upload();
    let stale: Promise<Response> | null = null;
    mockHooks.beforeTransaction = async () => {
      mockHooks.beforeTransaction = null;
      stale = create(grant, "image/png");
      await stale;
    };
    expect((await create(grant)).status).toBe(201);
    expect((await stale!).status).toBe(415);
    expect(mockRows).toHaveLength(1);
    expect(rowsPointAtObjects()).toBe(true);
  });

  it("answers a replay of a committed grant with its row and no storage call", async () => {
    const grant = await upload();
    await create(grant);
    fakeStorage.calls.length = 0;
    vi.mocked(globalThis.fetch, { deep: true }).mockClear();
    const res = await create(grant);
    expect(res.status).toBe(200);
    expect((await res.json()).data.id).toBe(mockRows[0]!.id);
    expect(fakeStorage.calls).toEqual([]);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("refuses a committer already erased before the replay lookup and any storage read, and deletes only the staged object", async () => {
    const grant = await upload();
    await create(grant);
    fakeStorage.put("upload-staging", `documents/${grant}`, PDF_BYTES);
    fakeStorage.calls.length = 0;
    vi.mocked(globalThis.fetch, { deep: true }).mockClear();
    mockHooks.erasedAtStart = true;
    const res = await create(grant);
    expect(res.status).toBe(403);
    expect(fakeStorage.calls).toEqual([
      `remove:upload-staging/documents/${grant}`,
    ]);
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(mockRows).toHaveLength(1);
    expect(rowsPointAtObjects()).toBe(true);
  });

  it("recognises a material stored under the old single-uuid key by exact match", async () => {
    const grant = await upload();
    mockRows.push({
      id: "legacy",
      consultationPlanId: "plan-1",
      storagePath: grant,
    });
    fakeStorage.calls.length = 0;
    const res = await create(grant);
    expect((await res.json()).data.id).toBe("legacy");
    expect(fakeStorage.calls).toEqual([]);
  });

  it("keeps the fresh copy and the staged object when the write's outcome is unknown", async () => {
    const grant = await upload();
    mockHooks.failTransaction = true;
    expect((await create(grant)).status).toBe(500);
    expect(fakeStorage.keys("documents")).toHaveLength(1);
    expect(staged(grant)).toBe(true);
  });

  it("deletes the fresh copy and the staged object when the material limit refuses inside the transaction", async () => {
    for (let i = 0; i < 25; i += 1) {
      mockRows.push({
        id: `m${i}`,
        consultationPlanId: "plan-1",
        storagePath: `${FOLDER}/held-${i}.pdf`,
        sessionOrdinal: null,
        classId: null,
        webinarId: null,
      });
    }
    const grant = await upload();
    expect((await create(grant)).status).toBe(409);
    expect(mockRows).toHaveLength(25);
    expect(fakeStorage.keys("documents")).toEqual([]);
    expect(staged(grant)).toBe(false);
  });

  it("a material removed, then a replay of its grant: refused while no staged object is left", async () => {
    const row = await committed();
    const grant = `${row.storagePath.split(".")[0]}.pdf`;
    expect((await handleDeleteMaterial(row.id)).status).toBe(200);
    expect((await create(grant)).status).toBe(404);
    expect(mockRows).toHaveLength(0);
  });

  it("a material removed, then a replay of its grant: a surviving staged object publishes a new key", async () => {
    const row = await committed();
    const grant = `${row.storagePath.split(".")[0]}.pdf`;
    expect((await handleDeleteMaterial(row.id)).status).toBe(200);
    fakeStorage.put("upload-staging", `documents/${grant}`, PDF_BYTES);
    expect((await create(grant)).status).toBe(201);
    expect(mockRows[0]!.storagePath).not.toBe(row.storagePath);
    expect(rowsPointAtObjects()).toBe(true);
  });
});

describe("replace", () => {
  it("points the row at a fresh key and deletes the previous key only after the swap is won", async () => {
    const row = await committed();
    const previous = row.storagePath;
    const grant = await upload();
    mockLog.length = 0;
    fakeStorage.hooks.beforeRemove = (bucket, paths) => {
      if (bucket === "documents" && paths.includes(previous)) {
        mockLog.push("delete-previous");
      }
    };
    expect((await replace(row.id, grant)).status).toBe(200);
    expect(row.storagePath).toMatch(
      new RegExp(`^${grant.slice(0, -".pdf".length)}\\.${UUID}\\.pdf$`),
    );
    expect(mockLog).toEqual(["swap", "delete-previous"]);
    expect(fakeStorage.has("documents", previous)).toBe(false);
    expect(rowsPointAtObjects()).toBe(true);
    expect(staged(grant)).toBe(false);
  });

  it("loses the swap: keeps the previous key, deletes only its own copy and keeps the staged object", async () => {
    const row = await committed();
    const previous = row.storagePath;
    const grant = await upload();
    mockHooks.beforeTransaction = async () => {
      mockHooks.beforeTransaction = null;
      row.storagePath = `${FOLDER}/moved.pdf`;
      fakeStorage.put("documents", row.storagePath, PDF_BYTES);
    };
    const res = await replace(row.id, grant);
    expect(res.status).toBe(409);
    expect(fakeStorage.has("documents", previous)).toBe(true);
    expect(fakeStorage.keys("documents").sort()).toEqual(
      [previous, row.storagePath].sort(),
    );
    expect(staged(grant)).toBe(true);
  });

  it("answers a replay of the grant the row holds with no storage call", async () => {
    const row = await committed();
    const grant = await upload();
    await replace(row.id, grant);
    fakeStorage.calls.length = 0;
    const res = await replace(row.id, grant);
    expect(res.status).toBe(200);
    expect(fakeStorage.calls).toEqual([]);
  });

  it("refuses a committer already erased before the replay check and any storage read, and deletes only the staged object", async () => {
    const row = await committed();
    const grant = await upload();
    await replace(row.id, grant);
    const key = mockRows[0]!.storagePath;
    fakeStorage.put("upload-staging", `documents/${grant}`, PDF_BYTES);
    fakeStorage.calls.length = 0;
    mockHooks.erasedAtStart = true;
    const res = await replace(row.id, grant);
    expect(res.status).toBe(403);
    expect(fakeStorage.calls).toEqual([
      `remove:upload-staging/documents/${grant}`,
    ]);
    expect(mockRows[0]!.storagePath).toBe(key);
    expect(rowsPointAtObjects()).toBe(true);
  });

  it("valid first, then a stale type claim: the stale one replays and the row's object exists", async () => {
    const row = await committed();
    const grant = await upload();
    expect((await replace(row.id, grant)).status).toBe(200);
    expect((await replace(row.id, grant, "image/png")).status).toBe(200);
    expect(rowsPointAtObjects()).toBe(true);
  });

  it("stale first: the valid one finds no staged object and the row keeps its object", async () => {
    const row = await committed();
    const previous = row.storagePath;
    const grant = await upload();
    expect((await replace(row.id, grant, "image/png")).status).toBe(415);
    expect((await replace(row.id, grant)).status).toBe(404);
    expect(row.storagePath).toBe(previous);
    expect(rowsPointAtObjects()).toBe(true);
  });

  it("stale between the valid one's copy and its swap: the row's object exists", async () => {
    const row = await committed();
    const grant = await upload();
    let stale: Promise<Response> | null = null;
    mockHooks.beforeTransaction = async () => {
      mockHooks.beforeTransaction = null;
      stale = replace(row.id, grant, "image/png");
      await stale;
    };
    expect((await replace(row.id, grant)).status).toBe(200);
    expect((await stale!).status).toBe(415);
    expect(rowsPointAtObjects()).toBe(true);
  });

  it("keeps the fresh copy, the staged object and the previous key when the write's outcome is unknown", async () => {
    const row = await committed();
    const previous = row.storagePath;
    const grant = await upload();
    mockHooks.failTransaction = true;
    expect((await replace(row.id, grant)).status).toBe(500);
    expect(fakeStorage.keys("documents")).toHaveLength(2);
    expect(fakeStorage.has("documents", previous)).toBe(true);
    expect(staged(grant)).toBe(true);
    expect(row.storagePath).toBe(previous);
  });

  it("refuses another material's published key as a replacement before any storage call", async () => {
    const a = await committed();
    const b = await committed();
    fakeStorage.calls.length = 0;
    expect((await replace(b.id, a.storagePath)).status).toBe(400);
    expect(fakeStorage.calls).toEqual([]);
    expect(rowsPointAtObjects()).toBe(true);
  });
});

describe.each([
  [
    "create",
    (grant: string, mimeType?: string) => create(grant, mimeType),
    201,
  ],
  [
    "replace",
    (grant: string, mimeType?: string) =>
      replace(mockRows[0]!.id, grant, mimeType),
    200,
  ],
] as const)("the private claim of a %s", (label, send, ok) => {
  /** The grant to send: for a replace, staged after a committed material exists. */
  async function stage(): Promise<string> {
    if (label === "replace") {
      await committed();
      fakeStorage.calls.length = 0;
    }
    return upload();
  }
  /** The row the send wrote or swapped. */
  const target = () => mockRows.at(-1)!;

  it("publishes the checked bytes when the staged object is replaced between the check and the publish", async () => {
    const grant = await stage();
    fakeStorage.hooks.afterRead = () => {
      fakeStorage.hooks.afterRead = null;
      fakeStorage.objects.delete(`upload-staging/documents/${grant}`);
      fakeStorage.put("upload-staging", `documents/${grant}`, EXE_BYTES);
    };
    expect((await send(grant)).status).toBe(ok);
    expect(target().storagePath).toMatch(
      new RegExp(`^${grant.slice(0, -".pdf".length)}\\.${UUID}\\.pdf$`),
    );
    expect(
      fakeStorage.objects.get(`documents/${target().storagePath}`),
    ).toEqual(PDF_BYTES);
  });

  it("deletes the claim after a success", async () => {
    const grant = await stage();
    expect((await send(grant)).status).toBe(ok);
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
    expect(rowsPointAtObjects()).toBe(true);
  });

  it("answers a claim copy that cannot be made as an unavailable staged object", async () => {
    const grant = await stage();
    fakeStorage.hooks.failCopy = (to) => to.startsWith("upload-staging/");
    expect((await send(grant)).status).toBe(503);
    expect(staged(grant)).toBe(true);
    expect(rowsPointAtObjects()).toBe(true);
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

describe("a lost acknowledgement", () => {
  it("of a create keeps the saved file and the staged object, and the retry answers success with the file", async () => {
    const grant = await upload();
    mockHooks.failAfterCommit = true;
    expect((await create(grant)).status).toBe(500);
    const [row] = mockRows;
    expect(fakeStorage.has("documents", row!.storagePath)).toBe(true);
    expect(staged(grant)).toBe(true);
    const retry = await create(grant);
    expect(retry.status).toBe(200);
    expect((await retry.json()).data.id).toBe(row!.id);
    expect(mockRows).toHaveLength(1);
    expect(rowsPointAtObjects()).toBe(true);
  });

  it("of a replace keeps the saved file and the staged object, and the retry answers success with the file", async () => {
    const row = await committed();
    const grant = await upload();
    mockHooks.failAfterCommit = true;
    expect((await replace(row.id, grant)).status).toBe(500);
    expect(row.storagePath).toMatch(
      new RegExp(`^${grant.slice(0, -".pdf".length)}\\.${UUID}\\.pdf$`),
    );
    expect(fakeStorage.has("documents", row.storagePath)).toBe(true);
    expect(staged(grant)).toBe(true);
    expect((await replace(row.id, grant)).status).toBe(200);
    expect(rowsPointAtObjects()).toBe(true);
  });
});
