/**
 * @jest-environment node
 */

/**
 * Certificate files: only the owner attaches one, under that certification's
 * own folder in the private `documents` bucket, checked by its bytes; a path a
 * row already holds is answered from the row before any storage read; replacing or removing
 * deletes the previous object after the write; the download is a 60-second
 * signed redirect for the owner and verification staff and a 404 for anyone
 * else. Every storage client is mocked; no request leaves the process.
 */

const SUPABASE = "https://proj.supabase.co";
process.env.NEXT_PUBLIC_SUPABASE_URL = SUPABASE;

const calls: string[] = [];
const objects = new Map<string, Uint8Array>();

const mockDeleteAsset = jest.fn(async (bucket: string, path: string) => {
  calls.push(`delete:${bucket}/${path}`);
  objects.delete(path);
  return true;
});
const mockRemoveObjects = jest.fn(async (bucket: string, paths: string[]) => {
  calls.push(`remove:${bucket}/${paths.join(",")}`);
  return true;
});
const KEY = "11111111-2222-4333-8444-555555555555";
const bucketApi = {
  info: jest.fn(async (path: string) =>
    objects.has(path)
      ? { data: { size: objects.get(path)!.length }, error: null }
      : { data: null, error: { status: 404 } },
  ),
  createSignedUrl: jest.fn(
    async (path: string, ttl: number, _opts?: unknown) => ({
      data: { signedUrl: `https://signed.test/${path}?ttl=${ttl}` },
      error: null,
    }),
  ),
  createSignedUploadUrl: jest.fn(async (path: string) => ({
    data: { signedUrl: `${SUPABASE}/upload/${path}`, token: "tok" },
    error: null,
  })),
  remove: jest.fn(async (paths: string[]) => {
    for (const p of paths) {
      calls.push(`delete:documents/${p}`);
      objects.delete(p);
    }
    return { data: [], error: null };
  }),
};
jest.mock("@/lib/supabase-storage-core", () => ({
  deleteAsset: (bucket: string, path: string) => mockDeleteAsset(bucket, path),
  removeObjects: (bucket: string, paths: string[]) =>
    mockRemoveObjects(bucket, paths),
  deleteAppointmentDocument: jest.fn(async () => true),
  ensureBucketExists: jest.fn(async () => true),
  generateStorageFileName: (mime: string) =>
    `${KEY}.${mime === "application/pdf" ? "pdf" : "png"}`,
  supabaseAdmin: { storage: { from: () => bucketApi } },
}));
global.fetch = jest.fn(async (url: string) => {
  const path = new URL(url).pathname.slice(1);
  const bytes = objects.get(path);
  return bytes
    ? new Response(bytes.slice(0, 4096), { status: 206 })
    : new Response(null, { status: 404 });
}) as unknown as typeof fetch;

const mockSession = jest.fn();
jest.mock("@/lib/auth-server", () => ({
  getSession: () => mockSession(),
}));
jest.mock("@/lib/rate-limit", () => ({
  applyRateLimit: jest.fn(async () => null),
  documentUploadUrlLimiter: {},
  documentCommitLimiter: {},
}));
const mockPurge = jest.fn();
jest.mock("@/lib/data/public-cache", () => ({
  purgeExpertSurfaces: (...a: unknown[]) => mockPurge(...a),
}));
jest.mock("@/lib/observability/report", () => ({
  reportSentryMessage: jest.fn(),
  reportSentryError: jest.fn(),
}));
jest.mock("@sentry/nextjs", () => ({ captureException: jest.fn() }));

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
const mockOwner = { erased: false };
jest.mock("@/lib/prisma", () => {
  const db: Record<string, unknown> = {
    $queryRaw: jest.fn(async () => (mockOwner.erased ? [] : [{ id: "u1" }])),
    $transaction: jest.fn(async (fn: (tx: unknown) => unknown) => fn(db)),
  };
  return { __esModule: true, default: Object.assign(db, mockModels()) };
});
function mockModels() {
  return {
    certification: {
      findFirst: jest.fn(async (args: { where: Partial<CertRow> }) => {
        const r = certs.find((c) =>
          Object.entries(args.where).every(
            ([key, value]) => c[key as keyof CertRow] === value,
          ),
        );
        return r ? pick(r) : null;
      }),
      findUnique: jest.fn(async (args: { where: { id: string } }) => {
        const r = certs.find((c) => c.id === args.where.id);
        return r ? pick(r) : null;
      }),
      count: jest.fn(
        async (args: { where: { fileStoragePath: string } }) =>
          certs.filter((c) => c.fileStoragePath === args.where.fileStoragePath)
            .length,
      ),
      updateMany: jest.fn(
        async (args: {
          where: { id: string; userId: string; fileStoragePath: string | null };
          data: Partial<CertRow>;
        }) => {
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
    consultantProfile: {
      findUnique: jest.fn(async () => ({ id: "cp1" })),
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
  jest.clearAllMocks();
  calls.length = 0;
  objects.clear();
  certs.length = 0;
  mockOwner.erased = false;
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

describe("upload-url", () => {
  it("mints a key under the certification's own folder for the caller's certification", async () => {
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
      uploadUrl: `${SUPABASE}/upload/${pathFor("u1", "c1")}`,
      storagePath: pathFor("u1", "c1"),
      mimeType: "application/pdf",
    });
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
    expect(bucketApi.createSignedUploadUrl).not.toHaveBeenCalled();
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
  it("attaches a real PDF and answers what settings show", async () => {
    signIn("u1");
    objects.set(pathFor("u1", "c1"), PDF);
    const body = commitBody(pathFor("u1", "c1"));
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
    expect(certs[0]).toMatchObject({
      fileStoragePath: pathFor("u1", "c1"),
      fileMimeType: "application/pdf",
    });
    expect(mockPurge).toHaveBeenCalledWith("cp1");
  });

  it("deletes a renamed executable and writes nothing", async () => {
    signIn("u1");
    objects.set(pathFor("u1", "c1"), EXE);
    const res = await commit(
      post(commitBody(pathFor("u1", "c1"))),
      params("c1"),
    );
    expect(res.status).toBe(415);
    expect((await res.json()).code).toBe("UNSUPPORTED_FILE_TYPE");
    expect(objects.has(pathFor("u1", "c1"))).toBe(false);
    expect(certs[0].fileStoragePath).toBeNull();
  });

  it("attaches nothing for an owner erased while the commit was in flight, and deletes the upload", async () => {
    signIn("u1");
    objects.set(pathFor("u1", "c1"), PDF);
    mockOwner.erased = true;
    const res = await commit(
      post(commitBody(pathFor("u1", "c1"))),
      params("c1"),
    );
    expect(res.status).toBe(404);
    expect(certs[0].fileStoragePath).toBeNull();
    expect(objects.has(pathFor("u1", "c1"))).toBe(false);
    expect(mockPurge).not.toHaveBeenCalled();
  });

  it("refuses another user's certification and deletes the uncommitted upload", async () => {
    signIn("u1");
    objects.set(pathFor("u1", "c1"), PDF);
    const res = await commit(
      post(commitBody(pathFor("u1", "c1"))),
      params("c2"),
    );
    expect(res.status).toBe(404);
    expect(certs[1].fileStoragePath).toBeNull();
    expect(objects.has(pathFor("u1", "c1"))).toBe(false);
  });

  it("refuses an object outside the caller's folder without touching it", async () => {
    signIn("u1");
    objects.set(pathFor("u2", "c2"), PDF);
    const res = await commit(
      post(commitBody(pathFor("u2", "c2"))),
      params("c1"),
    );
    expect(res.status).toBe(400);
    expect(objects.has(pathFor("u2", "c2"))).toBe(true);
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
    objects.set(older, PDF);
    objects.set(pathFor("u1", "c1"), PDF);
    const res = await commit(
      post(commitBody(pathFor("u1", "c1"))),
      params("c1"),
    );
    expect(res.status).toBe(200);
    expect(calls).toEqual(["write", `delete:documents/${older}`]);
    expect(certs[0].fileStoragePath).toBe(pathFor("u1", "c1"));
  });

  it("answers a replayed commit with the committed file and deletes nothing", async () => {
    signIn("u1");
    objects.set(pathFor("u1", "c1"), PDF);
    await commit(post(commitBody(pathFor("u1", "c1"))), params("c1"));
    calls.length = 0;
    const res = await commit(
      post(commitBody(pathFor("u1", "c1"))),
      params("c1"),
    );
    expect(res.status).toBe(200);
    expect(calls).toEqual([]);
    expect(objects.has(pathFor("u1", "c1"))).toBe(true);
  });

  it("replays a file committed under the earlier folder layout without reading storage", async () => {
    signIn("u1");
    Object.assign(certs[0], {
      fileStoragePath: legacyPathFor("u1"),
      fileOriginalName: "aws.pdf",
      fileMimeType: "application/pdf",
      fileSize: PDF.length,
    });
    objects.set(legacyPathFor("u1"), PDF);
    const res = await commit(
      post(commitBody(legacyPathFor("u1"))),
      params("c1"),
    );
    expect(res.status).toBe(200);
    expect(bucketApi.info).not.toHaveBeenCalled();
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
      objects.set(held, PDF);
      const before = { ...certs[0] };
      const res = await commit(
        post({ ...commitBody(held), mimeType: "image/png" }),
        params("c3"),
      );
      expect(res.status).toBe(400);
      expect(objects.has(held)).toBe(true);
      expect(certs[0]).toEqual(before);
      expect(certs[2].fileStoragePath).toBeNull();
      expect(calls).toEqual([]);
      expect(bucketApi.info).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["another certification's folder", pathFor("u1", "c3")],
    ["the caller's folder outside any certification", legacyPathFor("u1")],
  ])(
    "refuses an uncommitted path in %s before any storage read",
    async (_where, path) => {
      signIn("u1");
      objects.set(path, PDF);
      const res = await commit(post(commitBody(path)), params("c1"));
      expect(res.status).toBe(400);
      expect((await res.json()).code).toBe("INVALID_INPUT");
      expect(bucketApi.info).not.toHaveBeenCalled();
      expect(objects.has(path)).toBe(true);
      expect(certs[0].fileStoragePath).toBeNull();
    },
  );

  it("answers a conflict from the row, without reading storage, when another certification holds the path", async () => {
    signIn("u1");
    const held = pathFor("u1", "c1", "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee");
    Object.assign(certs[2], {
      fileStoragePath: held,
      fileOriginalName: "other.pdf",
      fileMimeType: "application/pdf",
      fileSize: EXE.length,
    });
    objects.set(held, EXE);
    const res = await commit(post(commitBody(held)), params("c1"));
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("SUPERSEDED");
    expect(bucketApi.info).not.toHaveBeenCalled();
    expect(objects.has(held)).toBe(true);
    expect(certs[0].fileStoragePath).toBeNull();
    expect(certs[2].fileStoragePath).toBe(held);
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
    objects.set(pathFor("u1", "c1"), PDF);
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
      `https://signed.test/${pathFor("u1", "c1")}?ttl=60`,
    );
    expect(res.headers.get("cache-control")).toBe("private, no-store");
  });

  it("answers 404 to another signed-in user", async () => {
    signIn("u2", "CONSULTANT");
    expect((await get()).status).toBe(404);
    expect(bucketApi.createSignedUrl).not.toHaveBeenCalled();
  });

  it("answers 404 to an anonymous caller", async () => {
    signIn(null);
    expect((await get()).status).toBe(404);
    expect(bucketApi.createSignedUrl).not.toHaveBeenCalled();
  });

  it("answers 404 for a certification with no file", async () => {
    signIn("u2", "CONSULTANT");
    const res = await GET(new Request("http://localhost/x"), params("c2"));
    expect(res.status).toBe(404);
  });
});

describe("DELETE", () => {
  it("deletes the object, then clears the columns", async () => {
    signIn("u1");
    Object.assign(certs[0], {
      fileStoragePath: pathFor("u1", "c1"),
      fileOriginalName: "aws.pdf",
      fileMimeType: "application/pdf",
      fileSize: 8,
    });
    objects.set(pathFor("u1", "c1"), PDF);
    const res = await DELETE(new Request("http://localhost/x"), params("c1"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ removed: true });
    expect(calls).toEqual([`delete:documents/${pathFor("u1", "c1")}`, "write"]);
    expect(certs[0]).toMatchObject({
      fileStoragePath: null,
      fileOriginalName: null,
      fileMimeType: null,
      fileSize: null,
    });
  });

  it("answers 404 for another user's certification", async () => {
    signIn("u2");
    Object.assign(certs[0], { fileStoragePath: pathFor("u1", "c1") });
    const res = await DELETE(new Request("http://localhost/x"), params("c1"));
    expect(res.status).toBe(404);
    expect(calls).toEqual([]);
  });
});
