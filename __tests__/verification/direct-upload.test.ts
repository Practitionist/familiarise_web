/**
 * @vitest-environment node
 */

/**
 * Verification documents upload straight to storage: the presign keeps the
 * gate, the rate limit and the quota preflight; the commit keeps the byte
 * check and the Serializable admission recheck; the download is a signed
 * redirect for the same four readers and 404 for anyone else.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
const mockGetSession = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth-server", () => ({
  getSession: () => mockGetSession(),
}));
const mockApplyRateLimit = vi.hoisted(() =>
  vi.fn(async (..._args: unknown[]): Promise<Response | null> => null),
);
vi.mock("@/lib/rate-limit", () => ({
  applyRateLimit: (...a: unknown[]) => mockApplyRateLimit(...a),
  documentUploadLimiter: { name: "upload" },
  documentCommitLimiter: { name: "commit" },
}));
const mockCreateSignedUploadUrl = vi.hoisted(() =>
  vi.fn(async function () {
    return {
      data: { signedUrl: "https://proj.supabase.co/sign/x", token: "t" },
      error: null,
    };
  }),
);
const mockDeleteAsset = vi.hoisted(() =>
  vi.fn(async (..._a: unknown[]) => true),
);
const mockCopy = vi.hoisted(() =>
  vi.fn(async function (
    _from: string,
    to: string,
    _opts: { destinationBucket: string },
  ) {
    return {
      data: { path: to },
      error: null,
    };
  }),
);
vi.mock("@/lib/supabase-storage-core", () => ({
  supabaseAdmin: {
    storage: {
      from: () => ({
        createSignedUploadUrl: mockCreateSignedUploadUrl,
        copy: mockCopy,
      }),
    },
  },
  ensureBucketExists: vi.fn(async () => true),
  generateStorageFileName: () => "11111111-2222-4333-8444-555555555555.pdf",
  deleteAsset: (...a: unknown[]) => mockDeleteAsset(...a),
}));
const mockVerify = vi.hoisted(() => vi.fn());
const mockSign = vi.hoisted(() =>
  vi.fn(async function (..._a: unknown[]) {
    return {
      ok: true,
      signedUrl: "https://proj.supabase.co/signed/doc",
    };
  }),
);
vi.mock("@/lib/documents/storage-verify", () => ({
  verifyDirectUploadedObject: (...a: unknown[]) => mockVerify(...a),
  createSignedStorageUrl: (...a: unknown[]) => mockSign(...a),
}));
vi.mock("@/lib/observability/report", () => ({
  reportSentryError: vi.fn(),
}));

const MB = 1024 * 1024;
const counters = vi.hoisted(() => ({ ownedBytes: 0, outstanding: 0 }));
const db = vi.hoisted(() => ({
  // The uploader as the commit first reads it; a live user unless a test says otherwise.
  user: {
    findUnique: vi.fn(async function () {
      return { erasedAt: null as Date | null };
    }),
  },
  expertProfile: { findUnique: vi.fn() },
  profileVerificationDocument: {
    aggregate: vi.fn(async function () {
      return {
        _sum: { fileSize: counters.ownedBytes },
      };
    }),
    count: vi.fn(async (_args: { where: object }) => counters.outstanding),
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    create: vi.fn(async function (args: { data: object }) {
      return {
        id: "doc_1",
        ...args.data,
      };
    }),
  },
  // The owner's share lock reads no row once erasure has stamped the user.
  $queryRaw: vi.fn(async (..._a: unknown[]) => [{ id: "u1" }]),
  $transaction: vi.fn(),
}));
db.$transaction.mockImplementation(async (fn: (tx: typeof db) => unknown) =>
  fn(db),
);
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  get default() {
    return db;
  },
}));

import { POST as uploadUrl } from "@/app/api/verification/documents/upload-url/route";
import { POST as commit } from "@/app/api/verification/documents/commit/route";
import { GET as download } from "@/app/api/verification/documents/[documentId]/download/route";
import * as documentsRoute from "@/app/api/verification/documents/route";

const PATH = "verification/u1/11111111-2222-4333-8444-555555555555.pdf";
const STAGED = `documents/${PATH}`;
/** The fresh key the commit copied to in `documents`. */
const publishedKey = () =>
  mockCopy.mock.calls.find((c) => c[2].destinationBucket === "documents")![1];
/** The private claim the commit checked, in the staging bucket. */
const claimKey = () =>
  mockCopy.mock.calls.find(
    (c) => c[2].destinationBucket === "upload-staging",
  )![1];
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

beforeEach(() => {
  vi.clearAllMocks();
  counters.ownedBytes = 0;
  counters.outstanding = 0;
  mockGetSession.mockResolvedValue({
    user: { id: "u1", role: "CONSULTANT", onboardingCompleted: false },
  });
  db.expertProfile.findUnique.mockResolvedValue({ id: "cp1" });
  db.profileVerificationDocument.findFirst.mockResolvedValue(null);
  mockVerify.mockResolvedValue({
    ok: true,
    fileName: "f.pdf",
    fileSize: 2 * MB,
    mimeType: "application/pdf",
  });
});

describe("POST /api/verification/documents/upload-url", () => {
  it("mints a key under the caller's verification folder, rate limited per user", async () => {
    const res = await post(uploadUrl, { ...declared, fileSize: 2 * MB });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      uploadUrl: "https://proj.supabase.co/sign/x",
      storagePath: PATH,
      mimeType: "application/pdf",
    });
    expect(mockApplyRateLimit).toHaveBeenCalledWith(
      { name: "upload" },
      "verification-docs:u1",
    );
  });

  it.each([
    [
      "an executable type",
      { mimeType: "application/x-msdownload", fileSize: MB },
    ],
    ["SVG", { mimeType: "image/svg+xml", fileSize: MB }],
    ["over 10 MB", { mimeType: "application/pdf", fileSize: 10 * MB + 1 }],
  ])("refuses %s before minting", async (_label, file) => {
    const res = await post(uploadUrl, { ...declared, ...file });
    expect(res.status).toBe(400);
    expect(mockCreateSignedUploadUrl).not.toHaveBeenCalled();
  });

  it("refuses past the 40 MB quota and at 5 outstanding uploads", async () => {
    counters.ownedBytes = 39 * MB;
    let res = await post(uploadUrl, { ...declared, fileSize: 2 * MB });
    expect(await res.json()).toMatchObject({ code: "QUOTA_EXCEEDED" });
    counters.ownedBytes = 0;
    counters.outstanding = 5;
    res = await post(uploadUrl, { ...declared, fileSize: MB });
    expect(await res.json()).toMatchObject({ code: "TOO_MANY_OUTSTANDING" });
    expect(mockCreateSignedUploadUrl).not.toHaveBeenCalled();
  });

  it("refuses a caller with no expert profile outside onboarding", async () => {
    db.expertProfile.findUnique.mockResolvedValue(null);
    const res = await post(uploadUrl, {
      ...declared,
      onboarding: false,
      fileSize: MB,
    });
    expect(res.status).toBe(403);
  });
});

describe("POST /api/verification/documents/commit", () => {
  it("checks a claim copy of the staged bytes under the caller's own prefix and writes the row from the stored size", async () => {
    const res = await post(commit, { ...declared, storagePath: PATH });
    expect(res.status).toBe(200);
    expect(mockCopy).toHaveBeenCalledWith(STAGED, claimKey(), {
      destinationBucket: "upload-staging",
    });
    expect(claimKey()).toMatch(
      /^documents\/verification\/u1\/11111111-2222-4333-8444-555555555555\.claim-[0-9a-f-]{36}\.pdf$/,
    );
    expect(mockVerify).toHaveBeenCalledWith({
      bucket: "upload-staging",
      storagePath: claimKey(),
      requiredPrefix: "documents/verification/u1/",
      claimedMimeType: "application/pdf",
    });
    expect(db.profileVerificationDocument.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        uploadedByUserId: "u1",
        verificationId: null,
        fileSize: 2 * MB,
        storagePath: publishedKey(),
      }),
    });
    expect(
      db.profileVerificationDocument.create.mock.calls[0][0].data,
    ).not.toHaveProperty("fileUrl");
    expect((await res.json()).data).toMatchObject({
      id: "doc_1",
      fileUrl: "/api/verification/documents/doc_1/download",
      status: "uploaded",
    });
  });

  it("refuses bytes that do not match the declared type", async () => {
    mockVerify.mockResolvedValue({ ok: false, code: "UNSUPPORTED_FILE_TYPE" });
    const res = await post(commit, { ...declared, storagePath: PATH });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/contents do not match/);
    expect(db.profileVerificationDocument.create).not.toHaveBeenCalled();
  });

  it("re-checks the quota inside the Serializable transaction and deletes the fresh copy and the staged object", async () => {
    db.profileVerificationDocument.aggregate.mockResolvedValueOnce({
      _sum: { fileSize: 39 * MB },
    });
    const res = await post(commit, { ...declared, storagePath: PATH });
    expect(await res.json()).toMatchObject({ code: "QUOTA_EXCEEDED" });
    expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      isolationLevel: "Serializable",
    });
    expect(mockDeleteAsset.mock.calls).toEqual([
      ["upload-staging", claimKey()],
      ["documents", publishedKey()],
      ["upload-staging", STAGED],
    ]);
  });

  it("writes no row for an owner erased while the commit was in flight, and deletes the fresh copy and the staged object", async () => {
    db.$queryRaw.mockResolvedValueOnce([]);
    const res = await post(commit, { ...declared, storagePath: PATH });
    expect(res.status).toBe(403);
    expect(db.profileVerificationDocument.create).not.toHaveBeenCalled();
    expect(mockDeleteAsset.mock.calls).toEqual([
      ["upload-staging", claimKey()],
      ["documents", publishedKey()],
      ["upload-staging", STAGED],
    ]);
  });

  it("answers a replay with the row already committed", async () => {
    db.profileVerificationDocument.findFirst.mockResolvedValue({
      id: "doc_0",
      fileName: "f.pdf",
      originalName: "degree.pdf",
      fileSize: MB,
      mimeType: "application/pdf",
      storagePath: PATH,
      description: null,
    });
    const res = await post(commit, { ...declared, storagePath: PATH });
    expect((await res.json()).data).toMatchObject({
      id: "doc_0",
      fileUrl: "/api/verification/documents/doc_0/download",
    });
    expect(mockVerify).not.toHaveBeenCalled();
  });

  it("refuses a replay for an uploader already erased before the replay lookup, and deletes only the staged object", async () => {
    db.user.findUnique.mockResolvedValueOnce({ erasedAt: new Date(0) });
    db.profileVerificationDocument.findFirst.mockResolvedValue({
      id: "doc_0",
      storagePath: PATH,
    });
    const res = await post(commit, { ...declared, storagePath: PATH });
    expect(res.status).toBe(403);
    expect(db.profileVerificationDocument.findFirst).not.toHaveBeenCalled();
    expect(mockVerify).not.toHaveBeenCalled();
    expect(mockCopy).not.toHaveBeenCalled();
    expect(mockDeleteAsset.mock.calls).toEqual([["upload-staging", STAGED]]);
  });

  it("keeps its fresh copy and the staged object when the commit's transaction fails with an unknown outcome", async () => {
    db.$transaction.mockRejectedValueOnce(new Error("connection reset"));
    const res = await post(commit, { ...declared, storagePath: PATH });
    expect(res.status).toBe(500);
    expect(mockDeleteAsset.mock.calls).toEqual([
      ["upload-staging", claimKey()],
    ]);
    expect(db.profileVerificationDocument.count).not.toHaveBeenCalledWith({
      where: { storagePath: PATH },
    });
  });

  it("answers with the row an overlapping commit wrote, re-checked inside the transaction", async () => {
    db.profileVerificationDocument.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        id: "doc_0",
        fileName: "f.pdf",
        originalName: "degree.pdf",
        fileSize: MB,
        mimeType: "application/pdf",
        storagePath: PATH,
        description: null,
      });
    const res = await post(commit, { ...declared, storagePath: PATH });
    expect(res.status).toBe(200);
    expect((await res.json()).data.id).toBe("doc_0");
    expect(db.profileVerificationDocument.create).not.toHaveBeenCalled();
    // Its own copy is unreferenced; the other commit's row names the other copy.
    expect(mockDeleteAsset.mock.calls).toEqual([
      ["upload-staging", claimKey()],
      ["documents", publishedKey()],
      ["upload-staging", STAGED],
    ]);
  });

  it("is no longer a multipart POST on the collection route", () => {
    expect("POST" in documentsRoute).toBe(false);
  });
});

describe("GET /api/verification/documents/[documentId]/download", () => {
  const get = () =>
    download(
      new Request("http://x.test/api/verification/documents/d/download"),
      {
        params: Promise.resolve({ documentId: "doc_1" }),
      },
    );

  beforeEach(() => {
    db.profileVerificationDocument.findUnique.mockResolvedValue({
      storagePath: PATH,
      originalName: "degree.pdf",
      mimeType: "application/pdf",
      uploadedByUserId: "uploader",
      verification: { expertProfile: { userId: "consultant" } },
    });
  });

  it.each([
    ["the uploader", { id: "uploader", role: "LEARNER" }],
    ["the owning consultant", { id: "consultant", role: "CONSULTANT" }],
    ["ADMIN", { id: "a", role: "ADMIN" }],
    ["STAFF", { id: "s", role: "STAFF" }],
  ])("redirects %s to a signed link", async (_label, user) => {
    mockGetSession.mockResolvedValue({ user });
    const res = await get();
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(
      "https://proj.supabase.co/signed/doc",
    );
    expect(mockSign).toHaveBeenCalledWith(
      expect.objectContaining({ bucket: "documents", storagePath: PATH }),
    );
  });

  it("answers 404 to anyone else, and for a missing row", async () => {
    mockGetSession.mockResolvedValue({
      user: { id: "other", role: "CONSULTANT" },
    });
    expect((await get()).status).toBe(404);
    db.profileVerificationDocument.findUnique.mockResolvedValue(null);
    mockGetSession.mockResolvedValue({ user: { id: "a", role: "ADMIN" } });
    expect((await get()).status).toBe(404);
    expect(mockSign).not.toHaveBeenCalled();
  });

  it("answers 401 without a session", async () => {
    mockGetSession.mockResolvedValue(null);
    expect((await get()).status).toBe(401);
  });
});
