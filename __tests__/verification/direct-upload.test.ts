/**
 * @jest-environment node
 */

/**
 * Verification documents upload straight to storage: the presign keeps the
 * gate, the rate limit and the quota preflight; the commit keeps the byte
 * check and the Serializable admission recheck; the download is a signed
 * redirect for the same four readers and 404 for anyone else.
 */

jest.mock("@sentry/nextjs", () => ({ captureException: jest.fn() }));
const mockGetSession = jest.fn();
jest.mock("@/lib/auth-server", () => ({
  getSession: () => mockGetSession(),
}));
const mockApplyRateLimit = jest.fn(
  async (..._args: unknown[]): Promise<Response | null> => null,
);
jest.mock("@/lib/rate-limit", () => ({
  applyRateLimit: (...a: unknown[]) => mockApplyRateLimit(...a),
  documentUploadLimiter: { name: "upload" },
  documentCommitLimiter: { name: "commit" },
}));
const mockCreateSignedUploadUrl = jest.fn(async () => ({
  data: { signedUrl: "https://proj.supabase.co/sign/x", token: "t" },
  error: null,
}));
const mockDeleteAsset = jest.fn(async (..._a: unknown[]) => true);
jest.mock("@/lib/supabase-storage-core", () => ({
  supabaseAdmin: {
    storage: {
      from: () => ({ createSignedUploadUrl: mockCreateSignedUploadUrl }),
    },
  },
  ensureBucketExists: jest.fn(async () => true),
  generateStorageFileName: () => "11111111-2222-4333-8444-555555555555.pdf",
  deleteAsset: (...a: unknown[]) => mockDeleteAsset(...a),
}));
const mockVerify = jest.fn();
const mockSign = jest.fn(async (..._a: unknown[]) => ({
  ok: true,
  signedUrl: "https://proj.supabase.co/signed/doc",
}));
jest.mock("@/lib/documents/storage-verify", () => ({
  verifyDirectUploadedObject: (...a: unknown[]) => mockVerify(...a),
  createSignedStorageUrl: (...a: unknown[]) => mockSign(...a),
}));

const MB = 1024 * 1024;
const counters = { ownedBytes: 0, outstanding: 0, referencing: 0 };
const db = {
  consultantProfile: { findUnique: jest.fn() },
  profileVerificationDocument: {
    aggregate: jest.fn(async () => ({
      _sum: { fileSize: counters.ownedBytes },
    })),
    count: jest.fn(async (args: { where: { storagePath?: string } }) =>
      args.where.storagePath === undefined
        ? counters.outstanding
        : counters.referencing,
    ),
    findFirst: jest.fn(),
    findUnique: jest.fn(),
    create: jest.fn(async (args: { data: object }) => ({
      id: "doc_1",
      ...args.data,
    })),
    update: jest.fn(async (args: { data: object }) => ({
      id: "doc_1",
      fileName: "f.pdf",
      originalName: "degree.pdf",
      fileSize: 2 * MB,
      mimeType: "application/pdf",
      storagePath: "verification/u1/f.pdf",
      description: null,
      ...args.data,
    })),
  },
  // The owner's share lock reads no row once erasure has stamped the user.
  $queryRaw: jest.fn(async (..._a: unknown[]) => [{ id: "u1" }]),
  $transaction: jest.fn(),
};
db.$transaction.mockImplementation(async (fn: (tx: typeof db) => unknown) =>
  fn(db),
);
jest.mock("@/lib/prisma", () => ({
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
  jest.clearAllMocks();
  counters.ownedBytes = 0;
  counters.outstanding = 0;
  counters.referencing = 0;
  mockGetSession.mockResolvedValue({
    user: { id: "u1", role: "CONSULTANT", onboardingCompleted: false },
  });
  db.consultantProfile.findUnique.mockResolvedValue({ id: "cp1" });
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
    db.consultantProfile.findUnique.mockResolvedValue(null);
    const res = await post(uploadUrl, {
      ...declared,
      onboarding: false,
      fileSize: MB,
    });
    expect(res.status).toBe(403);
  });
});

describe("POST /api/verification/documents/commit", () => {
  it("checks the stored bytes under the caller's own prefix and writes the row from the stored size", async () => {
    const res = await post(commit, { ...declared, storagePath: PATH });
    expect(res.status).toBe(200);
    expect(mockVerify).toHaveBeenCalledWith({
      bucket: "documents",
      storagePath: PATH,
      requiredPrefix: "verification/u1/",
      claimedMimeType: "application/pdf",
    });
    expect(db.profileVerificationDocument.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        uploadedByUserId: "u1",
        verificationId: null,
        fileSize: 2 * MB,
      }),
    });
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

  it("re-checks the quota inside the Serializable transaction and deletes the refused object", async () => {
    db.profileVerificationDocument.aggregate.mockResolvedValueOnce({
      _sum: { fileSize: 39 * MB },
    });
    const res = await post(commit, { ...declared, storagePath: PATH });
    expect(await res.json()).toMatchObject({ code: "QUOTA_EXCEEDED" });
    expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      isolationLevel: "Serializable",
    });
    expect(mockDeleteAsset).toHaveBeenCalledWith("documents", PATH);
  });

  it("writes no row for an owner erased while the commit was in flight, and deletes the object", async () => {
    db.$queryRaw.mockResolvedValueOnce([]);
    const res = await post(commit, { ...declared, storagePath: PATH });
    expect(res.status).toBe(403);
    expect(db.profileVerificationDocument.create).not.toHaveBeenCalled();
    expect(mockDeleteAsset).toHaveBeenCalledWith("documents", PATH);
  });

  it("answers a replay with the row already committed", async () => {
    db.profileVerificationDocument.findFirst.mockResolvedValue({
      id: "doc_0",
      fileName: "f.pdf",
      originalName: "degree.pdf",
      fileSize: MB,
      mimeType: "application/pdf",
      fileUrl: "/api/verification/documents/doc_0/download",
      storagePath: PATH,
      description: null,
    });
    const res = await post(commit, { ...declared, storagePath: PATH });
    expect((await res.json()).data.id).toBe("doc_0");
    expect(mockVerify).not.toHaveBeenCalled();
  });

  it("keeps an object another row references when the commit's transaction fails", async () => {
    counters.referencing = 1;
    db.$transaction.mockRejectedValueOnce(new Error("connection reset"));
    const res = await post(commit, { ...declared, storagePath: PATH });
    expect(res.status).toBe(500);
    expect(db.profileVerificationDocument.count).toHaveBeenCalledWith({
      where: { storagePath: PATH },
    });
    expect(mockDeleteAsset).not.toHaveBeenCalled();
  });

  it("deletes an unreferenced object when the commit's transaction fails", async () => {
    db.$transaction.mockRejectedValueOnce(new Error("connection reset"));
    const res = await post(commit, { ...declared, storagePath: PATH });
    expect(res.status).toBe(500);
    expect(mockDeleteAsset).toHaveBeenCalledWith("documents", PATH);
  });

  it("keeps the object when the reference count itself fails", async () => {
    db.$transaction.mockRejectedValueOnce(new Error("connection reset"));
    db.profileVerificationDocument.count.mockRejectedValueOnce(
      new Error("connection reset"),
    );
    const res = await post(commit, { ...declared, storagePath: PATH });
    expect(res.status).toBe(500);
    expect(mockDeleteAsset).not.toHaveBeenCalled();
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
        fileUrl: "/api/verification/documents/doc_0/download",
        storagePath: PATH,
        description: null,
      });
    const res = await post(commit, { ...declared, storagePath: PATH });
    expect(res.status).toBe(200);
    expect((await res.json()).data.id).toBe("doc_0");
    expect(db.profileVerificationDocument.create).not.toHaveBeenCalled();
    expect(mockDeleteAsset).not.toHaveBeenCalled();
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
      verification: { consultantProfile: { userId: "consultant" } },
    });
  });

  it.each([
    ["the uploader", { id: "uploader", role: "CONSULTEE" }],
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
