/**
 * @vitest-environment node
 */

/**
 * Certificate files: only the owner attaches one. The browser uploads to
 * private `upload-staging` under `documents/certifications/<userId>/<certificationId>/`;
 * the commit checks a private claim copy of the staged bytes, copies the claim to a fresh key in the same
 * folder of `documents` and swaps the row's pointer by compare-and-swap; a
 * replay of the grant the row holds is answered before any storage read;
 * replacing or removing deletes the previous object after the write; the
 * download is a 60-second signed redirect for the owner and verification staff
 * and a 404 for anyone else. Every storage client is mocked; no request leaves the process.
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
const SUPABASE = vi.hoisted(() => "https://proj.supabase.co");
process.env.NEXT_PUBLIC_SUPABASE_URL = SUPABASE;

const calls: string[] = vi.hoisted(() => []);
// Every object as `bucket/path`.
const objects = vi.hoisted(() => new Map<string, Uint8Array>());

// A named point a mock pauses at once, when armed.
const gates = new Map<string, { reached: () => void; gate: Promise<void> }>();
function pauseAt(point: "remove" | "write") {
  let reached!: () => void;
  let release!: () => void;
  const paused = new Promise<void>((resolve) => (reached = resolve));
  gates.set(point, {
    reached,
    gate: new Promise<void>((resolve) => (release = resolve)),
  });
  return { paused, release: () => release() };
}
async function pass(point: "remove" | "write") {
  const held = gates.get(point);
  if (!held) return;
  gates.delete(point);
  held.reached();
  await held.gate;
}

const mockDeleteAsset = vi.hoisted(() =>
  vi.fn(async (bucket: string, path: string) => {
    calls.push(`delete:${bucket}/${path}`);
    objects.delete(`${bucket}/${path}`);
    return true;
  }),
);
const mockRemoveObjects = vi.hoisted(() =>
  vi.fn(async (bucket: string, paths: string[]) => {
    calls.push(`remove:${bucket}/${paths.join(",")}`);
    return true;
  }),
);
const KEY = vi.hoisted(() => "11111111-2222-4333-8444-555555555555");
const info = vi.hoisted(() =>
  vi.fn(async (bucket: string, path: string) => {
    const bytes = objects.get(`${bucket}/${path}`);
    return bytes
      ? { data: { size: bytes.length }, error: null }
      : { data: null, error: { status: 404 } };
  }),
);
const createSignedUrl = vi.hoisted(() =>
  vi.fn(async function (bucket: string, path: string, ttl: number) {
    return {
      data: { signedUrl: `https://signed.test/${bucket}/${path}?ttl=${ttl}` },
      error: null,
    };
  }),
);
const createSignedUploadUrl = vi.hoisted(() =>
  vi.fn(async function (bucket: string, path: string) {
    return {
      data: { signedUrl: `${SUPABASE}/upload/${bucket}/${path}`, token: "tok" },
      error: null,
    };
  }),
);
const copy = vi.hoisted(() =>
  vi.fn(
    async (
      bucket: string,
      from: string,
      to: string,
      opts: { destinationBucket: string },
    ) => {
      const destination = `${opts.destinationBucket}/${to}`;
      const source = objects.get(`${bucket}/${from}`);
      calls.push(`copy:${bucket}/${from}->${destination}`);
      if (!source || objects.has(destination)) {
        return { data: null, error: { status: source ? 409 : 404 } };
      }
      objects.set(destination, source);
      return { data: { path: to }, error: null };
    },
  ),
);
const bucketApi = await vi.hoisted(async () => (bucket: string) => ({
  info: (path: string) => info(bucket, path),
  createSignedUrl: (path: string, ttl: number) =>
    createSignedUrl(bucket, path, ttl),
  createSignedUploadUrl: (path: string) => createSignedUploadUrl(bucket, path),
  copy: (from: string, to: string, opts: { destinationBucket: string }) =>
    copy(bucket, from, to, opts),
  remove: async (paths: string[]) => {
    await pass("remove");
    for (const p of paths) {
      calls.push(`delete:${bucket}/${p}`);
      objects.delete(`${bucket}/${p}`);
    }
    return { data: [], error: null };
  },
}));
vi.mock("@/lib/supabase-storage-core", () => ({
  deleteAsset: (bucket: string, path: string) => mockDeleteAsset(bucket, path),
  removeObjects: (bucket: string, paths: string[]) =>
    mockRemoveObjects(bucket, paths),
  deleteAppointmentDocument: vi.fn(async () => true),
  ensureBucketExists: vi.fn(async () => true),
  generateStorageFileName: (mime: string) =>
    `${KEY}.${mime === "application/pdf" ? "pdf" : "png"}`,
  supabaseAdmin: { storage: { from: (bucket: string) => bucketApi(bucket) } },
}));
global.fetch = vi.fn(async (url: string) => {
  const key = new URL(url).pathname.slice(1);
  const bytes = objects.get(key);
  return bytes
    ? new Response(bytes.slice(0, 4096), { status: 206 })
    : new Response(null, { status: 404 });
}) as unknown as typeof fetch;

const mockSession = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth-server", () => ({
  getSession: () => mockSession(),
}));
vi.mock("@/lib/rate-limit", () => ({
  applyRateLimit: vi.fn(async () => null),
  documentUploadUrlLimiter: {},
  documentCommitLimiter: {},
}));
const mockPurge = vi.hoisted(() => vi.fn());
vi.mock("@/lib/data/public-cache", () => ({
  purgeExpertSurfaces: (...a: unknown[]) => mockPurge(...a),
}));
vi.mock("@/lib/observability/report", () => ({
  reportSentryMessage: vi.fn(),
  reportSentryError: vi.fn(),
}));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

interface CertRow {
  id: string;
  userId: string;
  fileStoragePath: string | null;
  fileOriginalName: string | null;
  fileMimeType: string | null;
  fileSize: number | null;
}
const certs: CertRow[] = [];
const pick = (r: CertRow) => ({
  id: r.id,
  userId: r.userId,
  fileStoragePath: r.fileStoragePath,
  fileOriginalName: r.fileOriginalName,
  fileMimeType: r.fileMimeType,
  fileSize: r.fileSize,
});
// The owner's row as erasure leaves it; the share lock reads no row once it is erased.
// `erasedAtStart`: erased before the commit began; `erased`: erased while it was in flight.
const mockOwner = vi.hoisted(() => ({ erased: false, erasedAtStart: false }));
vi.mock("@/lib/prisma", () => {
  const db: Record<string, unknown> = {
    $queryRaw: vi.fn(async () => (mockOwner.erased ? [] : [{ id: "u1" }])),
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(db)),
  };
  return { __esModule: true, default: Object.assign(db, mockModels()) };
});
function mockModels() {
  return {
    user: {
      findUnique: vi.fn(async function () {
        return {
          erasedAt: mockOwner.erasedAtStart ? new Date(0) : null,
        };
      }),
    },
    certification: {
      findFirst: vi.fn(async (args: { where: Partial<CertRow> }) => {
        const r = certs.find((c) =>
          Object.entries(args.where).every(
            ([key, value]) => c[key as keyof CertRow] === value,
          ),
        );
        return r ? pick(r) : null;
      }),
      findUnique: vi.fn(async (args: { where: { id: string } }) => {
        const r = certs.find((c) => c.id === args.where.id);
        return r ? pick(r) : null;
      }),
      count: vi.fn(
        async (args: { where: { fileStoragePath: string } }) =>
          certs.filter((c) => c.fileStoragePath === args.where.fileStoragePath)
            .length,
      ),
      updateMany: vi.fn(
        async (args: {
          where: { id: string; userId: string; fileStoragePath: string | null };
          data: Partial<CertRow>;
        }) => {
          await pass("write");
          calls.push("write");
          const r = certs.find(
            (c) =>
              c.id === args.where.id &&
              c.userId === args.where.userId &&
              c.fileStoragePath === args.where.fileStoragePath,
          );
          if (!r) return { count: 0 };
          Object.assign(r, args.data);
          return { count: 1 };
        },
      ),
    },
    expertProfile: {
      findUnique: vi.fn(async function () {
        return { id: "cp1" };
      }),
    },
  };
}

import { GET, DELETE } from "@/app/api/user/certifications/[id]/file/route";
import { POST as uploadUrl } from "@/app/api/user/certifications/[id]/file/upload-url/route";
import { POST as commit } from "@/app/api/user/certifications/[id]/file/commit/route";
import {
  CertificateCommitRequestSchema,
  CertificateCommitResponseSchema,
  CertificateUploadUrlRequestSchema,
  CertificateUploadUrlResponseSchema,
} from "@/lib/profiles/certificate-file-contract";

const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]);
const EXE = new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00]);
const pathFor = (userId: string, certificationId: string, key = KEY) =>
  `certifications/${userId}/${certificationId}/${key}.pdf`;
/** A file committed before grants were bound to one certification. */
const legacyPathFor = (userId: string, key = KEY) =>
  `certifications/${userId}/${key}.pdf`;
/** Where the browser's PUT lands a grant: private staging, keyed by the destination. */
const stagedOf = (path: string) => `upload-staging/documents/${path}`;
const stage = (path: string, bytes: Uint8Array) =>
  objects.set(stagedOf(path), bytes);
/** The `documents` object the row's pointer names; null when it has none. */
const pointed = (row: CertRow) =>
  row.fileStoragePath ? `documents/${row.fileStoragePath}` : null;
/** The private claim the first commit checked: `upload-staging/<claim key>`. */
const claimOf = () => {
  const call = copy.mock.calls.find(
    ([, , , opts]) => opts.destinationBucket === "upload-staging",
  );
  return `upload-staging/${call![2]}`;
};
/** A key published from the grant `path`: `<folder>/<grantUuid>.<commitUuid>.<ext>`. */
const publishedFrom = (path: string) =>
  new RegExp(`^${path.slice(0, -".pdf".length)}\\.[0-9a-f-]{36}\\.pdf$`);

const signIn = (id: string | null, role = "CONSULTANT") =>
  mockSession.mockResolvedValue(id ? { user: { id, role } } : null);
const params = (id: string) => ({ params: Promise.resolve({ id }) });
const post = (body: unknown) =>
  new Request("http://localhost/x", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
const commitBody = (storagePath: string) => ({
  originalName: "aws.pdf",
  mimeType: "application/pdf",
  storagePath,
});

beforeEach(() => {
  vi.clearAllMocks();
  calls.length = 0;
  objects.clear();
  gates.clear();
  certs.length = 0;
  mockOwner.erased = false;
  mockOwner.erasedAtStart = false;
  certs.push(
    {
      id: "c1",
      userId: "u1",
      fileStoragePath: null,
      fileOriginalName: null,
      fileMimeType: null,
      fileSize: null,
    },
    {
      id: "c2",
      userId: "u2",
      fileStoragePath: null,
      fileOriginalName: null,
      fileMimeType: null,
      fileSize: null,
    },
    {
      id: "c3",
      userId: "u1",
      fileStoragePath: null,
      fileOriginalName: null,
      fileMimeType: null,
      fileSize: null,
    },
  );
});

/** Signs a grant for `certificationId` and PUTs `bytes` where its signed URL points. */
async function upload(
  certificationId: string,
  bytes: Uint8Array,
): Promise<string> {
  const res = await uploadUrl(
    post({
      originalName: "aws.pdf",
      mimeType: "application/pdf",
      fileSize: bytes.length,
    }),
    params(certificationId),
  );
  const minted = CertificateUploadUrlResponseSchema.parse(await res.json());
  objects.set(minted.uploadUrl.slice(`${SUPABASE}/upload/`.length), bytes);
  return minted.storagePath;
}

describe("upload-url", () => {
  it("signs a grant key in upload-staging under the certification's own folder", async () => {
    signIn("u1");
    const body = {
      originalName: "aws.pdf",
      mimeType: "application/pdf",
      fileSize: 1000,
    };
    expect(CertificateUploadUrlRequestSchema.safeParse(body).success).toBe(
      true,
    );
    const res = await uploadUrl(post(body), params("c1"));
    expect(res.status).toBe(200);
    const json: unknown = await res.json();
    expect(CertificateUploadUrlResponseSchema.parse(json)).toEqual({
      uploadUrl: `${SUPABASE}/upload/${stagedOf(pathFor("u1", "c1"))}`,
      storagePath: pathFor("u1", "c1"),
      mimeType: "application/pdf",
    });
    expect(createSignedUploadUrl.mock.calls).toEqual([
      ["upload-staging", `documents/${pathFor("u1", "c1")}`],
    ]);
  });

  it("answers 404 for another user's certification", async () => {
    signIn("u1");
    const res = await uploadUrl(
      post({
        originalName: "a.pdf",
        mimeType: "application/pdf",
        fileSize: 10,
      }),
      params("c2"),
    );
    expect(res.status).toBe(404);
    expect(createSignedUploadUrl).not.toHaveBeenCalled();
  });

  it("refuses a type that is not PDF, JPEG, PNG or WebP, and a file over 10 MB", async () => {
    signIn("u1");
    const docx = await uploadUrl(
      post({
        originalName: "a.docx",
        mimeType:
          "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        fileSize: 10,
      }),
      params("c1"),
    );
    expect(docx.status).toBe(400);
    const big = await uploadUrl(
      post({
        originalName: "a.pdf",
        mimeType: "application/pdf",
        fileSize: 10 * 1024 * 1024 + 1,
      }),
      params("c1"),
    );
    expect(big.status).toBe(400);
  });
});

describe("commit", () => {
  it("publishes a real PDF to a fresh key in the certification's folder and answers what settings show", async () => {
    signIn("u1");
    const grant = await upload("c1", PDF);
    const body = commitBody(grant);
    expect(CertificateCommitRequestSchema.safeParse(body).success).toBe(true);
    const res = await commit(post(body), params("c1"));
    expect(res.status).toBe(200);
    expect(CertificateCommitResponseSchema.parse(await res.json())).toEqual({
      file: {
        originalName: "aws.pdf",
        mimeType: "application/pdf",
        sizeBytes: PDF.length,
      },
    });
    expect(certs[0].fileStoragePath).toMatch(publishedFrom(grant));
    expect(certs[0].fileMimeType).toBe("application/pdf");
    expect(calls).toEqual([
      `copy:${stagedOf(grant)}->${claimOf()}`,
      `copy:${claimOf()}->${pointed(certs[0])}`,
      `delete:${claimOf()}`,
      "write",
      `delete:${stagedOf(grant)}`,
    ]);
    expect([...objects.keys()]).toEqual([pointed(certs[0])]);
    expect(mockPurge).toHaveBeenCalledWith("cp1");
  });

  it("deletes a refused staged file and its claim from staging, publishes nothing and writes nothing", async () => {
    signIn("u1");
    const grant = await upload("c1", EXE);
    const res = await commit(post(commitBody(grant)), params("c1"));
    expect(res.status).toBe(415);
    expect((await res.json()).code).toBe("UNSUPPORTED_FILE_TYPE");
    expect(calls).toEqual([
      `copy:${stagedOf(grant)}->${claimOf()}`,
      `delete:${claimOf()}`,
      `delete:${stagedOf(grant)}`,
      `delete:${claimOf()}`,
    ]);
    expect(calls.some((c) => c.includes("->documents/"))).toBe(false);
    expect(objects.size).toBe(0);
    expect(certs[0].fileStoragePath).toBeNull();
  });

  it("attaches nothing for an owner erased while the commit was in flight, and removes the published and staged objects", async () => {
    signIn("u1");
    const grant = await upload("c1", PDF);
    mockOwner.erased = true;
    const res = await commit(post(commitBody(grant)), params("c1"));
    expect(res.status).toBe(404);
    expect(certs[0].fileStoragePath).toBeNull();
    const [, [, , published]] = copy.mock.calls;
    expect(calls).toEqual([
      `copy:${stagedOf(grant)}->${claimOf()}`,
      `copy:${claimOf()}->documents/${published}`,
      `delete:${claimOf()}`,
      `delete:documents/${published}`,
      `delete:${stagedOf(grant)}`,
    ]);
    expect(objects.size).toBe(0);
    expect(mockPurge).not.toHaveBeenCalled();
  });

  it("keeps the fresh copy and the staged object when the write fails with an unknown outcome", async () => {
    signIn("u1");
    const grant = await upload("c1", PDF);
    (
      (await import("@/lib/prisma")).default.certification
        .updateMany as unknown as Mock
    ).mockRejectedValueOnce(new Error("connection reset"));
    const res = await commit(post(commitBody(grant)), params("c1"));
    expect(res.status).toBe(500);
    const [, [, , published]] = copy.mock.calls;
    expect(calls).toEqual([
      `copy:${stagedOf(grant)}->${claimOf()}`,
      `copy:${claimOf()}->documents/${published}`,
      `delete:${claimOf()}`,
    ]);
    expect([...objects.keys()].sort()).toEqual(
      [stagedOf(grant), `documents/${published}`].sort(),
    );
    expect(certs[0].fileStoragePath).toBeNull();
  });

  it("refuses another user's certification and touches nothing", async () => {
    signIn("u1");
    stage(pathFor("u1", "c1"), PDF);
    const res = await commit(
      post(commitBody(pathFor("u1", "c1"))),
      params("c2"),
    );
    expect(res.status).toBe(404);
    expect(certs[1].fileStoragePath).toBeNull();
    expect(calls).toEqual([]);
  });

  it("refuses an object outside the caller's folder without touching it", async () => {
    signIn("u1");
    stage(pathFor("u2", "c2"), PDF);
    const res = await commit(
      post(commitBody(pathFor("u2", "c2"))),
      params("c1"),
    );
    expect(res.status).toBe(400);
    expect(objects.has(stagedOf(pathFor("u2", "c2")))).toBe(true);
  });

  it("answers its own committed key from the row, and refuses a published key as a commit path otherwise", async () => {
    signIn("u1");
    await commit(post(commitBody(await upload("c1", PDF))), params("c1"));
    calls.length = 0;
    info.mockClear();
    const published = certs[0].fileStoragePath!;
    const res = await commit(post(commitBody(published)), params("c1"));
    expect(res.status).toBe(200);
    expect(calls).toEqual([]);
    certs[0].fileStoragePath = null;
    const fresh = await commit(post(commitBody(published)), params("c1"));
    expect(fresh.status).toBe(400);
    expect(info).not.toHaveBeenCalled();
  });

  it("replaces: the previous object is deleted only after the write", async () => {
    signIn("u1");
    const older = legacyPathFor("u1", "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee");
    Object.assign(certs[0], {
      fileStoragePath: older,
      fileOriginalName: "old.pdf",
      fileMimeType: "application/pdf",
      fileSize: 8,
    });
    objects.set(`documents/${older}`, PDF);
    const grant = await upload("c1", PDF);
    const res = await commit(post(commitBody(grant)), params("c1"));
    expect(res.status).toBe(200);
    expect(calls).toEqual([
      `copy:${stagedOf(grant)}->${claimOf()}`,
      `copy:${claimOf()}->${pointed(certs[0])}`,
      `delete:${claimOf()}`,
      "write",
      `delete:${stagedOf(grant)}`,
      `delete:documents/${older}`,
    ]);
    expect(certs[0].fileStoragePath).toMatch(publishedFrom(grant));
  });

  it("answers a replayed commit by its grant uuid with the committed file, before any storage read", async () => {
    signIn("u1");
    const grant = await upload("c1", PDF);
    await commit(post(commitBody(grant)), params("c1"));
    const committed = pointed(certs[0]);
    calls.length = 0;
    info.mockClear();
    stage(grant, PDF);
    const res = await commit(post(commitBody(grant)), params("c1"));
    expect(res.status).toBe(200);
    expect(calls).toEqual([]);
    expect(info).not.toHaveBeenCalled();
    expect(pointed(certs[0])).toBe(committed);
  });

  it("refuses an owner already erased before the replay lookup and any storage read, and deletes only the staged object", async () => {
    signIn("u1");
    const grant = await upload("c1", PDF);
    await commit(post(commitBody(grant)), params("c1"));
    const committed = pointed(certs[0]);
    calls.length = 0;
    info.mockClear();
    copy.mockClear();
    stage(grant, PDF);
    mockOwner.erasedAtStart = true;
    const res = await commit(post(commitBody(grant)), params("c1"));
    expect(res.status).toBe(404);
    expect(calls).toEqual([`delete:${stagedOf(grant)}`]);
    expect(info).not.toHaveBeenCalled();
    expect(copy).not.toHaveBeenCalled();
    expect(pointed(certs[0])).toBe(committed);
  });

  it("a retry after a write whose answer was lost answers the file and purges the public profile", async () => {
    signIn("u1");
    const grant = await upload("c1", PDF);
    const updateMany = (await import("@/lib/prisma")).default.certification
      .updateMany as unknown as Mock;
    const write = updateMany.getMockImplementation()!;
    updateMany.mockImplementationOnce(async (args: unknown) => {
      await write(args);
      throw new Error("connection reset");
    });
    const lost = await commit(post(commitBody(grant)), params("c1"));
    expect(lost.status).toBe(500);
    expect(certs[0].fileStoragePath).toMatch(publishedFrom(grant));
    expect(mockPurge).not.toHaveBeenCalled();

    const retry = await commit(post(commitBody(grant)), params("c1"));
    expect(retry.status).toBe(200);
    expect(mockPurge).toHaveBeenCalledWith("cp1");
  });

  it("replays a file committed under the earlier folder layout without reading storage", async () => {
    signIn("u1");
    Object.assign(certs[0], {
      fileStoragePath: legacyPathFor("u1"),
      fileOriginalName: "aws.pdf",
      fileMimeType: "application/pdf",
      fileSize: PDF.length,
    });
    objects.set(`documents/${legacyPathFor("u1")}`, PDF);
    const res = await commit(
      post(commitBody(legacyPathFor("u1"))),
      params("c1"),
    );
    expect(res.status).toBe(200);
    expect(info).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it.each([
    ["the earlier folder layout", legacyPathFor("u1")],
    ["its own certification's folder", pathFor("u1", "c1")],
  ])(
    "refuses a commit for another certification naming a committed file in %s, deleting nothing",
    async (_layout, held) => {
      signIn("u1");
      Object.assign(certs[0], {
        fileStoragePath: held,
        fileOriginalName: "aws.pdf",
        fileMimeType: "application/pdf",
        fileSize: PDF.length,
      });
      objects.set(`documents/${held}`, PDF);
      const before = { ...certs[0] };
      const res = await commit(
        post({ ...commitBody(held), mimeType: "image/png" }),
        params("c3"),
      );
      expect(res.status).toBe(400);
      expect(objects.has(`documents/${held}`)).toBe(true);
      expect(certs[0]).toEqual(before);
      expect(certs[2].fileStoragePath).toBeNull();
      expect(calls).toEqual([]);
      expect(info).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["another certification's folder", pathFor("u1", "c3")],
    ["the caller's folder outside any certification", legacyPathFor("u1")],
  ])(
    "refuses an uncommitted path in %s before any storage read",
    async (_where, path) => {
      signIn("u1");
      stage(path, PDF);
      const res = await commit(post(commitBody(path)), params("c1"));
      expect(res.status).toBe(400);
      expect((await res.json()).code).toBe("INVALID_INPUT");
      expect(info).not.toHaveBeenCalled();
      expect(objects.has(stagedOf(path))).toBe(true);
      expect(certs[0].fileStoragePath).toBeNull();
    },
  );

  it("a commit naming a key a row holds reads only staging and never touches the committed object", async () => {
    signIn("u1");
    const held = pathFor("u1", "c1", "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee");
    Object.assign(certs[2], {
      fileStoragePath: held,
      fileOriginalName: "other.pdf",
      fileMimeType: "application/pdf",
      fileSize: EXE.length,
    });
    objects.set(`documents/${held}`, EXE);
    const res = await commit(post(commitBody(held)), params("c1"));
    expect(res.status).toBe(404);
    expect(copy.mock.calls.map(([bucket, from]) => [bucket, from])).toEqual([
      ["upload-staging", `documents/${held}`],
    ]);
    expect(info).not.toHaveBeenCalled();
    expect(objects.has(`documents/${held}`)).toBe(true);
    expect(certs[0].fileStoragePath).toBeNull();
    expect(certs[2].fileStoragePath).toBe(held);
  });
});

describe("two commits of one grant, one with a stale type claim", () => {
  const stale = (grant: string) => ({
    ...commitBody(grant),
    mimeType: "image/png",
  });

  it("the stale commit pauses in the verifier's delete while the right one commits: the row's object exists", async () => {
    signIn("u1");
    const grant = await upload("c1", PDF);
    const { paused, release } = pauseAt("remove");
    const staleCommit = commit(post(stale(grant)), params("c1"));
    await paused;
    const right = await commit(post(commitBody(grant)), params("c1"));
    release();
    expect(right.status).toBe(200);
    expect((await staleCommit).status).toBe(415);
    expect(certs[0].fileMimeType).toBe("application/pdf");
    expect(pointed(certs[0])).not.toBeNull();
    expect(objects.has(pointed(certs[0])!)).toBe(true);
  });

  it("the right commit pauses before its write while the stale one is refused: the row's object exists", async () => {
    signIn("u1");
    const grant = await upload("c1", PDF);
    const { paused, release } = pauseAt("write");
    const rightCommit = commit(post(commitBody(grant)), params("c1"));
    await paused;
    const refused = await commit(post(stale(grant)), params("c1"));
    release();
    expect(refused.status).toBe(415);
    expect((await rightCommit).status).toBe(200);
    expect(certs[0].fileMimeType).toBe("application/pdf");
    expect(pointed(certs[0])).not.toBeNull();
    expect(objects.has(pointed(certs[0])!)).toBe(true);
  });

  it("the stale commit after the right one answers the committed file and deletes nothing", async () => {
    signIn("u1");
    const grant = await upload("c1", PDF);
    expect((await commit(post(commitBody(grant)), params("c1"))).status).toBe(
      200,
    );
    calls.length = 0;
    const res = await commit(post(stale(grant)), params("c1"));
    expect(res.status).toBe(200);
    expect(calls).toEqual([]);
    expect(objects.has(pointed(certs[0])!)).toBe(true);
  });
});

describe("GET (download)", () => {
  beforeEach(() => {
    Object.assign(certs[0], {
      fileStoragePath: pathFor("u1", "c1"),
      fileOriginalName: "aws.pdf",
      fileMimeType: "application/pdf",
      fileSize: 8,
    });
    objects.set(`documents/${pathFor("u1", "c1")}`, PDF);
  });
  const get = () =>
    GET(new Request("http://localhost/x?disposition=inline"), params("c1"));

  it.each([
    ["the owner", "u1", "CONSULTANT"],
    ["ADMIN", "staff1", "ADMIN"],
    ["STAFF", "staff2", "STAFF"],
  ])("redirects %s to a 60-second signed link", async (_who, id, role) => {
    signIn(id, role);
    const res = await get();
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(
      `https://signed.test/documents/${pathFor("u1", "c1")}?ttl=60`,
    );
    expect(res.headers.get("cache-control")).toBe("private, no-store");
  });

  it("answers 404 to another signed-in user", async () => {
    signIn("u2", "CONSULTANT");
    expect((await get()).status).toBe(404);
    expect(createSignedUrl).not.toHaveBeenCalled();
  });

  it("answers 404 to an anonymous caller", async () => {
    signIn(null);
    expect((await get()).status).toBe(404);
    expect(createSignedUrl).not.toHaveBeenCalled();
  });

  it("answers 404 for a certification with no file", async () => {
    signIn("u2", "CONSULTANT");
    const res = await GET(new Request("http://localhost/x"), params("c2"));
    expect(res.status).toBe(404);
  });
});

describe("DELETE", () => {
  const withFile = () => {
    Object.assign(certs[0], {
      fileStoragePath: pathFor("u1", "c1"),
      fileOriginalName: "aws.pdf",
      fileMimeType: "application/pdf",
      fileSize: 8,
    });
    objects.set(`documents/${pathFor("u1", "c1")}`, PDF);
  };
  const reported = async () =>
    (await import("@/lib/observability/report")).reportSentryMessage;

  it("clears the columns in one write, then deletes the object", async () => {
    signIn("u1");
    withFile();
    const res = await DELETE(new Request("http://localhost/x"), params("c1"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ removed: true });
    expect(calls).toEqual(["write", `delete:documents/${pathFor("u1", "c1")}`]);
    expect(certs[0]).toMatchObject({
      fileStoragePath: null,
      fileOriginalName: null,
      fileMimeType: null,
      fileSize: null,
    });
    expect(objects.has(`documents/${pathFor("u1", "c1")}`)).toBe(false);
  });

  it("deletes nothing when the column write fails", async () => {
    signIn("u1");
    withFile();
    (
      (await import("@/lib/prisma")).default.certification
        .updateMany as unknown as Mock
    ).mockRejectedValueOnce(new Error("connection reset"));
    const res = await DELETE(new Request("http://localhost/x"), params("c1"));
    expect(res.status).toBe(500);
    expect(mockDeleteAsset).not.toHaveBeenCalled();
    expect(certs[0].fileStoragePath).toBe(pathFor("u1", "c1"));
    expect(objects.has(`documents/${pathFor("u1", "c1")}`)).toBe(true);
  });

  it("leaves the columns null and reports once when the object delete fails", async () => {
    signIn("u1");
    withFile();
    mockDeleteAsset.mockResolvedValueOnce(false);
    const res = await DELETE(new Request("http://localhost/x"), params("c1"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ removed: true });
    expect(certs[0].fileStoragePath).toBeNull();
    expect(await reported()).toHaveBeenCalledTimes(1);
  });

  it("a retry after a removal that cleared the columns but stopped before the purge purges the public profile", async () => {
    signIn("u1");
    withFile();
    mockDeleteAsset.mockRejectedValueOnce(new Error("storage timeout"));
    const stopped = await DELETE(
      new Request("http://localhost/x"),
      params("c1"),
    );
    expect(stopped.status).toBe(500);
    expect(certs[0].fileStoragePath).toBeNull();
    expect(mockPurge).not.toHaveBeenCalled();

    const retry = await DELETE(new Request("http://localhost/x"), params("c1"));
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual({ removed: false });
    expect(mockPurge).toHaveBeenCalledWith("cp1");
  });

  it("answers 404 for another user's certification", async () => {
    signIn("u2");
    Object.assign(certs[0], { fileStoragePath: pathFor("u1", "c1") });
    const res = await DELETE(new Request("http://localhost/x"), params("c1"));
    expect(res.status).toBe(404);
    expect(calls).toEqual([]);
  });
});
