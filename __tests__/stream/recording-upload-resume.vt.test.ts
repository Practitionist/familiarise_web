/**
 * @vitest-environment node
 */

/**
 * The status route answers what R2 and the row now say: an upload R2 assembled
 * before the row recorded it reads ASSEMBLED, one R2 lost reads ABORTED, and
 * neither gets parts signed. Parts are signed only for the file the session holds.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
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
const r2 = vi.hoisted(() => ({
  listR2MultipartParts: vi.fn(),
  headR2Object: vi.fn(),
  createR2PresignedUploadPartUrl: vi.fn(
    (o: { partNumber: number }) => `https://r2/part/${o.partNumber}`,
  ),
}));
vi.mock("@/lib/storage/r2-client", async () => ({
  ...(await vi.importActual<typeof import("@/lib/storage/r2-client")>(
    "@/lib/storage/r2-client",
  )),
  listR2MultipartParts: (...a: unknown[]) =>
    r2.listR2MultipartParts(...(a as [])),
  headR2Object: (...a: unknown[]) => r2.headR2Object(...(a as [])),
  createR2PresignedUploadPartUrl: (o: { partNumber: number }) =>
    r2.createR2PresignedUploadPartUrl(o),
}));

const MiB = 1024 * 1024;
const FINGERPRINT = "a".repeat(64);
const row: Record<string, unknown> = vi.hoisted(() => ({}));
const freshRow = () => ({
  id: "s-1",
  status: "OPEN",
  storageKey: "recordings/r-1/upload-s-1.mp4",
  r2UploadId: "u-1",
  sizeBytes: 40 * MiB,
  partSizeBytes: 16 * MiB,
  originalName: "talk.mp4",
  occurrenceId: "occ-1",
  recordingId: "r-1",
  uploadedById: "host-1",
  rejectReason: null,
  contentFingerprint: FINGERPRINT as string | null,
  expiresAt: new Date(Date.now() + 60_000),
  createdAt: new Date(),
});
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    multipartUpload: {
      findFirst: async () => ({ ...row }),
      findUnique: async () => ({ ...row }),
      updateMany: async ({
        where,
        data,
      }: {
        where: { id: string; status: string };
        data: Record<string, unknown>;
      }) => {
        if (where.id !== row.id || where.status !== row.status) {
          return { count: 0 };
        }
        Object.assign(row, data);
        return { count: 1 };
      },
    },
  },
}));

import { NextRequest } from "next/server";

import { GET } from "@/app/api/stream/recordings/uploads/[uploadId]/route";
import { POST as presign } from "@/app/api/stream/recordings/uploads/[uploadId]/parts/route";
import { R2NoSuchUploadError } from "@/lib/storage/r2-client";
import { uploadSessionSchema } from "@/lib/storage/multipart-contract";

const params = { params: Promise.resolve({ uploadId: "s-1" }) };
const readStatus = async () => {
  const res = await GET(
    new NextRequest("http://localhost/api/stream/recordings/uploads/s-1"),
    params,
  );
  return { status: res.status, json: await res.json() };
};
const askParts = async (body: unknown) => {
  const res = await presign(
    new NextRequest(
      "http://localhost/api/stream/recordings/uploads/s-1/parts",
      { method: "POST", body: JSON.stringify(body) },
    ),
    params,
  );
  return { status: res.status, json: await res.json() };
};

beforeEach(() => {
  vi.clearAllMocks();
  for (const key of Object.keys(row)) delete row[key];
  Object.assign(row, freshRow());
});

describe("status after R2 stopped holding the multipart upload", () => {
  it("reads ASSEMBLED when R2 completed the object and the row never recorded it, and signs no part", async () => {
    r2.listR2MultipartParts.mockRejectedValue(new R2NoSuchUploadError("k"));
    r2.headR2Object.mockResolvedValue({ contentLength: 40 * MiB });

    const res = await readStatus();
    expect(res.status).toBe(200);
    expect(uploadSessionSchema.parse(res.json)).toMatchObject({
      status: "ASSEMBLED",
      uploadedPartNumbers: [],
    });
    expect(row.status).toBe("ASSEMBLED");

    const parts = await askParts({
      partNumbers: [1, 2, 3],
      contentFingerprint: FINGERPRINT,
    });
    expect(parts).toEqual({
      status: 409,
      json: expect.objectContaining({ code: "UPLOAD_CLOSED" }),
    });
    expect(r2.createR2PresignedUploadPartUrl).not.toHaveBeenCalled();
  });

  it.each([
    ["no object", null],
    ["an object of another size", { contentLength: 40 * MiB - 1 }],
  ])("reads ABORTED when R2 holds %s", async (_label, head) => {
    r2.listR2MultipartParts.mockRejectedValue(new R2NoSuchUploadError("k"));
    r2.headR2Object.mockResolvedValue(head);

    const res = await readStatus();
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ status: "ABORTED" });
    expect(row.status).toBe("ABORTED");
  });

  it("lists the held parts of an upload R2 still holds, as before", async () => {
    r2.listR2MultipartParts.mockResolvedValue([
      { partNumber: 1, size: 16 * MiB, etag: "a" },
    ]);
    const res = await readStatus();
    expect(res.json).toMatchObject({
      status: "OPEN",
      uploadedPartNumbers: [1],
      contentFingerprint: FINGERPRINT,
    });
    expect(r2.headR2Object).not.toHaveBeenCalled();
  });
});

describe("presigning parts checks the file", () => {
  it("signs the parts of the file the session was opened with", async () => {
    const res = await askParts({
      partNumbers: [1, 2],
      contentFingerprint: FINGERPRINT,
    });
    expect(res.status).toBe(200);
    expect(r2.createR2PresignedUploadPartUrl).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["another file's fingerprint", FINGERPRINT, "b".repeat(64)],
    ["a session without a fingerprint", null, FINGERPRINT],
  ])(
    "refuses %s with UPLOAD_FILE_MISMATCH and signs nothing",
    async (_label, stored, sent) => {
      row.contentFingerprint = stored;
      const res = await askParts({
        partNumbers: [1],
        contentFingerprint: sent,
      });
      expect(res).toEqual({
        status: 409,
        json: expect.objectContaining({ code: "UPLOAD_FILE_MISMATCH" }),
      });
      expect(r2.createR2PresignedUploadPartUrl).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["no fingerprint", { partNumbers: [1] }],
    [
      "an uppercase fingerprint",
      { partNumbers: [1], contentFingerprint: "A".repeat(64) },
    ],
  ])("refuses %s as invalid input", async (_label, body) => {
    const res = await askParts(body);
    expect(res).toEqual({
      status: 400,
      json: expect.objectContaining({ code: "INVALID_INPUT" }),
    });
    expect(r2.createR2PresignedUploadPartUrl).not.toHaveBeenCalled();
  });
});
