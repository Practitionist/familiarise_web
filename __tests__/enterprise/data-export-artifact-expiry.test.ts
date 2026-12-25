/** @vitest-environment node */

import { beforeEach, describe, expect, it, vi } from "vitest";
const mockArtifactFindMany = vi.hoisted(() => vi.fn());
const mockArtifactUpdateMany = vi.hoisted(() => vi.fn());
const mockArtifactDeleteMany = vi.hoisted(() => vi.fn());
const mockJobFindFirst = vi.hoisted(() => vi.fn());
const mockJobUpdateMany = vi.hoisted(() => vi.fn());
const mockArtifactCreate = vi.hoisted(() => vi.fn());
const mockAuditCreate = vi.hoisted(() => vi.fn());
const mockMembershipFindUnique = vi.hoisted(() => vi.fn());
const mockInfo = vi.hoisted(() => vi.fn());
const mockStorageRemove = vi.hoisted(() => vi.fn());
const mockRecordSystemError = vi.hoisted(() => vi.fn());
const mockStageReadyEmail = vi.hoisted(() => vi.fn());
const mockAttemptStaged = vi.hoisted(() => vi.fn());
const mockStageReadyNotification = vi.hoisted(() => vi.fn());
const mockAttemptNotification = vi.hoisted(() => vi.fn());
const mockStorageUpload = vi.hoisted(() => vi.fn());
const mockGetBucket = vi.hoisted(() => vi.fn());
const mockCreateBucket = vi.hoisted(() => vi.fn());
const mockUpdateBucket = vi.hoisted(() => vi.fn());

vi.hoisted(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://storage.test";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role-test";
});

vi.mock("../../lib/prisma", () => {
  const db = {
    orgDataExportArtifact: {
      findMany: (...args: unknown[]) => mockArtifactFindMany(...args),
      updateMany: (...args: unknown[]) => mockArtifactUpdateMany(...args),
      deleteMany: (...args: unknown[]) => mockArtifactDeleteMany(...args),
      create: (...args: unknown[]) => mockArtifactCreate(...args),
    },
    orgDataExportJob: {
      findFirst: (...args: unknown[]) => mockJobFindFirst(...args),
      updateMany: (...args: unknown[]) => mockJobUpdateMany(...args),
    },
    orgMembership: {
      findUnique: (...args: unknown[]) => mockMembershipFindUnique(...args),
      findMany: async () => [],
    },
    organization: { findUnique: async () => ({ name: "Example org" }) },
    contract: { findMany: async () => [] },
    program: { findMany: async () => [] },
    organizationInvoice: { findMany: async () => [] },
    organizationEarnings: { findMany: async () => [] },
    organizationPayout: { findMany: async () => [] },
    orgAuditLog: {
      create: (...args: unknown[]) => mockAuditCreate(...args),
      findMany: async () => [],
    },
    $transaction: async (
      fn: ((tx: unknown) => unknown) | Promise<unknown>[],
    ) => (typeof fn === "function" ? fn(db) : Promise.all(fn)),
  };
  return { __esModule: true, default: db };
});

vi.mock("../../lib/cron/with-cron-lock", () => ({
  LONG_JOB_TTL_MS: 35 * 60 * 1000,
  withCronLock: (_job: string, _opts: unknown, fn: () => unknown) => fn(),
}));

vi.mock("../../lib/enterprise/system-events", () => ({
  recordSystemError: (...args: unknown[]) => mockRecordSystemError(...args),
}));

vi.mock("../../lib/compliance/dpdp", () => ({
  checkConsentBatch: async () => new Set<string>(),
}));

vi.mock("../../lib/email/senders/money", () => ({
  stageOrgOperationalEmail: (...args: unknown[]) =>
    mockStageReadyEmail(...args),
}));

vi.mock("../../lib/email/send-to-recipients", () => ({
  attemptStaged: (...args: unknown[]) => mockAttemptStaged(...args),
}));

vi.mock("../../lib/novu/org-workflows", () => ({
  notifyOrgDataExportReady: (...args: unknown[]) =>
    mockStageReadyNotification(...args),
}));

vi.mock("../../lib/novu/outbox", () => ({
  attemptTrigger: (...args: unknown[]) => mockAttemptNotification(...args),
}));

vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({
    storage: {
      getBucket: (...args: unknown[]) => mockGetBucket(...args),
      createBucket: (...args: unknown[]) => mockCreateBucket(...args),
      updateBucket: (...args: unknown[]) => mockUpdateBucket(...args),
      from: (bucket: string) => ({
        remove: (paths: string[]) => mockStorageRemove(bucket, paths),
        info: (...args: unknown[]) => mockInfo(...args),
        upload: (...args: unknown[]) => mockStorageUpload(...args),
      }),
    },
  }),
}));

import { processDataExports } from "../../scripts/cleanup/process-data-exports";

const attemptStartedAt = new Date("2026-10-01T00:00:00.000Z");
const artifact = {
  exportJobId: "export-1",
  attemptStartedAt,
  bucket: "org-exports",
  storagePath: "org-1/export-1/1790812800000.json",
  expiresAt: new Date("2026-10-08T00:00:00.000Z"),
  createdAt: new Date("2026-10-01T00:00:00.000Z"),
  lastDeleteAttemptedAt: null,
};

const privateBucket = {
  public: false,
  file_size_limit: 50 * 1024 * 1024,
  allowed_mime_types: ["application/json"],
};
const missingBucket = { data: null, error: { message: "Bucket not found" } };

beforeEach(() => {
  vi.clearAllMocks();
  mockArtifactFindMany.mockResolvedValue([artifact]);
  mockArtifactUpdateMany.mockResolvedValue({ count: 1 });
  mockArtifactDeleteMany.mockResolvedValue({ count: 1 });
  mockJobFindFirst.mockResolvedValue(null);
  mockJobUpdateMany.mockResolvedValue({ count: 0 });
  mockArtifactCreate.mockResolvedValue({});
  mockAuditCreate.mockResolvedValue({});
  mockMembershipFindUnique.mockResolvedValue(null);
  mockStageReadyEmail.mockResolvedValue([]);
  mockAttemptStaged.mockResolvedValue(undefined);
  mockStageReadyNotification.mockResolvedValue([]);
  mockAttemptNotification.mockResolvedValue({ success: true });
  mockStorageUpload.mockResolvedValue({ error: null });
  mockGetBucket.mockResolvedValue({ data: privateBucket, error: null });
  mockCreateBucket.mockResolvedValue({ error: null });
  mockUpdateBucket.mockResolvedValue({ error: null });
  mockStorageRemove.mockResolvedValue({
    data: [{ name: artifact.storagePath }],
    error: null,
  });
  mockInfo.mockResolvedValue({ data: null, error: { code: "NoSuchKey" } });
});

describe("export artifact expiry", () => {
  it("retains the owner when remove reports success but exact-path read-back is uncertain", async () => {
    mockInfo.mockResolvedValue({
      data: null,
      error: { message: "permission denied" },
    });

    const result = await processDataExports();

    expect(mockStorageRemove).toHaveBeenCalledWith(artifact.bucket, [
      artifact.storagePath,
    ]);
    expect(mockInfo).toHaveBeenCalledWith(artifact.storagePath);
    expect(mockArtifactDeleteMany).not.toHaveBeenCalled();
    expect(mockJobUpdateMany).not.toHaveBeenCalled();
    expect(result).toMatchObject({ expiryFailed: 1, success: false });
  });

  it("retires the owner only after exact-path read-back confirms absence", async () => {
    await processDataExports();

    expect(mockArtifactDeleteMany).toHaveBeenCalledWith({
      where: {
        exportJobId: artifact.exportJobId,
        attemptStartedAt,
        lastDeleteAttemptedAt: expect.any(Date),
      },
    });
  });

  it.each([
    { data: null, error: { code: "NoSuchBucket", status: 404 } },
    { data: null, error: { originalError: { status: 404 } } },
    { data: null, error: { code: "InvalidJWT", status: 401 } },
    { data: null, error: null },
    { data: { id: "still-present" }, error: null },
  ])(
    "retains ownership for ambiguous or present metadata: %j",
    async (readBack) => {
      mockInfo.mockResolvedValue(readBack);

      const result = await processDataExports();

      expect(mockArtifactDeleteMany).not.toHaveBeenCalled();
      expect(mockJobUpdateMany).not.toHaveBeenCalled();
      expect(result).toMatchObject({ expiryFailed: 1, success: false });
    },
  );

  it("does not create an artifact or upload when the claim CAS loses", async () => {
    mockArtifactFindMany.mockResolvedValue([]);
    mockJobFindFirst.mockResolvedValue({
      id: "export-2",
      status: "PENDING",
      startedAt: null,
      organizationId: "org-1",
      requestedByOrgMembershipId: "membership-1",
      kind: "PEOPLE",
    });
    mockJobUpdateMany.mockResolvedValue({ count: 0 });

    const result = await processDataExports();

    expect(result).toMatchObject({ picked: 0, superseded: 1 });
    expect(mockArtifactUpdateMany).not.toHaveBeenCalled();
    expect(mockArtifactCreate).not.toHaveBeenCalled();
    expect(mockStorageRemove).not.toHaveBeenCalled();
    expect(mockStorageUpload).not.toHaveBeenCalled();
  });

  it("reclaims a stale PROCESSING attempt with a newer token and stores only a safe failure", async () => {
    const previousToken = new Date("2026-10-01T00:00:00.000Z");
    mockArtifactFindMany.mockResolvedValue([]);
    mockJobFindFirst.mockResolvedValue({
      id: "export-stale",
      status: "PROCESSING",
      startedAt: previousToken,
      organizationId: "org-1",
      requestedByOrgMembershipId: "membership-1",
      kind: "FINANCE",
    });
    mockJobUpdateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 1 });
    mockMembershipFindUnique.mockResolvedValue({
      status: "ACTIVE",
      role: "MAINTAINER",
    });

    const result = await processDataExports();

    const claim = mockJobUpdateMany.mock.calls[0][0];
    expect(claim.where).toMatchObject({
      id: "export-stale",
      status: "PROCESSING",
      startedAt: previousToken,
    });
    expect(claim.data.startedAt.getTime()).toBeGreaterThan(
      previousToken.getTime(),
    );
    expect(mockArtifactCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        exportJobId: "export-stale",
        attemptStartedAt: claim.data.startedAt,
      }),
    });
    expect(result).toMatchObject({ failed: 1, success: false });
    expect(result.errors.join(" ")).not.toContain("Prisma");
    expect(mockJobUpdateMany.mock.calls[1][0].data.error).toBe(
      "The member who requested this export no longer has access to it.",
    );
    expect(mockRecordSystemError).toHaveBeenCalledTimes(1);
  });

  it("keeps READY and transport errors private when post-commit notices fail", async () => {
    const originalUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const originalServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://storage.example";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-key";
    mockArtifactFindMany.mockResolvedValue([]);
    mockJobFindFirst.mockResolvedValue({
      id: "export-ready",
      status: "PENDING",
      startedAt: null,
      organizationId: "org-1",
      requestedByOrgMembershipId: "membership-1",
      kind: "PEOPLE",
    });
    mockJobUpdateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 1 });
    mockArtifactUpdateMany.mockResolvedValue({ count: 1 });
    mockMembershipFindUnique.mockResolvedValue({
      status: "ACTIVE",
      role: "OWNER",
    });
    mockStageReadyEmail.mockResolvedValue([{ staged: null, message: {} }]);
    mockStageReadyNotification.mockResolvedValue([
      { id: "notice-1", status: "PENDING" },
    ]);
    const privateDetail =
      "recipient@example.test Bearer provider-token ?token=export-token";
    mockAttemptStaged.mockRejectedValue(new Error(privateDetail));
    mockAttemptNotification.mockRejectedValue(new Error(privateDetail));
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      const result = await processDataExports();

      expect(result).toMatchObject({ succeeded: 1, failed: 0, success: true });
      expect(mockJobUpdateMany).toHaveBeenCalledTimes(2);
      expect(mockJobUpdateMany.mock.calls[1][0].data.status).toBe("READY");
      expect(mockAttemptStaged).toHaveBeenCalledTimes(1);
      expect(mockAttemptNotification).toHaveBeenCalledTimes(1);
      expect(errorLog).toHaveBeenCalledTimes(2);
      for (const args of errorLog.mock.calls) {
        expect(args.every((value) => typeof value === "string")).toBe(true);
        expect(args.join(" ")).toContain("export-ready");
        expect(args.join(" ")).not.toContain("recipient@example.test");
        expect(args.join(" ")).not.toContain("provider-token");
        expect(args.join(" ")).not.toContain("export-token");
      }
    } finally {
      errorLog.mockRestore();
      if (originalUrl === undefined)
        delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      else process.env.NEXT_PUBLIC_SUPABASE_URL = originalUrl;
      if (originalServiceKey === undefined)
        delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      else process.env.SUPABASE_SERVICE_ROLE_KEY = originalServiceKey;
    }
  });

  it("does not publish or stage from an attempt whose finalization CAS lost", async () => {
    const oldToken = new Date("2026-10-01T00:00:00.000Z");
    mockArtifactFindMany.mockResolvedValue([]);
    mockJobFindFirst.mockResolvedValue({
      id: "export-raced",
      status: "PROCESSING",
      startedAt: oldToken,
      organizationId: "org-1",
      requestedByOrgMembershipId: "membership-1",
      kind: "PEOPLE",
    });
    mockJobUpdateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });
    mockMembershipFindUnique.mockResolvedValue({
      status: "ACTIVE",
      role: "OWNER",
    });

    const result = await processDataExports();

    const claimedAttempt = mockArtifactCreate.mock.calls[0][0].data;
    expect(claimedAttempt.attemptStartedAt.getTime()).toBeGreaterThan(
      oldToken.getTime(),
    );
    expect(claimedAttempt.storagePath).not.toBe(
      `org-1/export-raced/${oldToken.getTime()}.json`,
    );
    expect(result).toMatchObject({
      succeeded: 0,
      superseded: 1,
      success: true,
    });
    expect(mockJobUpdateMany).toHaveBeenCalledTimes(2);
    expect(mockJobUpdateMany.mock.calls[1][0].where).toMatchObject({
      status: "PROCESSING",
      startedAt: claimedAttempt.attemptStartedAt,
    });
    expect(
      mockJobUpdateMany.mock.calls.some(
        (call) => call[0].data.status === "FAILED",
      ),
    ).toBe(false);
    expect(mockAuditCreate).not.toHaveBeenCalled();
    expect(mockStageReadyEmail).not.toHaveBeenCalled();
    expect(mockStageReadyNotification).not.toHaveBeenCalled();
    expect(mockRecordSystemError).not.toHaveBeenCalled();
  });
});

describe("export bucket provisioning", () => {
  // A fresh module graph per case: a bucket once seen is remembered per process.
  async function runExport() {
    vi.resetModules();
    mockArtifactFindMany.mockResolvedValue([]);
    mockJobFindFirst.mockResolvedValue({
      id: "export-3",
      status: "PENDING",
      startedAt: null,
      organizationId: "org-1",
      requestedByOrgMembershipId: "membership-1",
      kind: "PEOPLE",
    });
    mockJobUpdateMany.mockResolvedValue({ count: 1 });
    mockArtifactUpdateMany.mockResolvedValue({ count: 1 });
    mockMembershipFindUnique.mockResolvedValue({
      status: "ACTIVE",
      role: "OWNER",
      userId: "user-1",
    });
    const job = await import("../../scripts/cleanup/process-data-exports");
    return job.processDataExports();
  }

  it("creates a missing bucket as private before the upload", async () => {
    mockGetBucket.mockResolvedValue(missingBucket);

    const result = await runExport();

    expect(mockCreateBucket).toHaveBeenCalledWith("org-exports", {
      public: false,
      fileSizeLimit: 50 * 1024 * 1024,
      allowedMimeTypes: ["application/json"],
    });
    expect(mockCreateBucket.mock.invocationCallOrder[0]).toBeLessThan(
      mockStorageUpload.mock.invocationCallOrder[0],
    );
    expect(result).toMatchObject({ succeeded: 1, success: true });
  });

  it.each([
    [
      "cannot be created",
      () => {
        mockGetBucket.mockResolvedValue(missingBucket);
        mockCreateBucket.mockResolvedValue({ error: { message: "denied" } });
      },
    ],
    [
      "is public and cannot be made private",
      () => {
        mockGetBucket.mockResolvedValue({
          data: { ...privateBucket, public: true },
          error: null,
        });
        mockUpdateBucket.mockResolvedValue({ error: { message: "denied" } });
      },
    ],
  ])(
    "uploads nothing and fails the job when the bucket %s",
    async (_, arrange) => {
      arrange();

      const result = await runExport();

      expect(mockStorageUpload).not.toHaveBeenCalled();
      expect(mockJobUpdateMany.mock.calls.at(-1)?.[0].data.status).toBe(
        "FAILED",
      );
      expect(result).toMatchObject({ failed: 1, success: false });
    },
  );
});
