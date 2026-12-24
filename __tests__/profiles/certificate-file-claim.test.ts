/** @vitest-environment node */
/**
 * A certificate file commit checks a private claim copy of the staged object
 * and publishes from it, and deletes its published copy only when its write
 * is known not to have happened: a lost commit acknowledgement keeps the file
 * the row names.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  EXE_BYTES,
  PDF_BYTES,
  claimCopies,
  claimsLeft,
  fakeStorage,
} from "../fixtures/fake-object-storage";

interface CertRow {
  id: string;
  userId: string;
  fileStoragePath: string | null;
  fileOriginalName: string | null;
  fileMimeType: string | null;
  fileSize: number | null;
}
const mockCert: CertRow = vi.hoisted(() => ({
  id: "c1",
  userId: "u1",
  fileStoragePath: null,
  fileOriginalName: null,
  fileMimeType: null,
  fileSize: null,
}));
const mockHooks = vi.hoisted(() => ({
  /** The write lands and then throws, as a lost commit acknowledgement does. */
  failAfterWrite: false,
  /** Another write moves the row first, so this compare-and-swap matches nothing. */
  moveBeforeWrite: null as string | null,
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
vi.mock("@/lib/observability/report", () => ({
  reportSentryError: vi.fn(),
  reportSentryMessage: vi.fn(),
}));
vi.mock("@/lib/data/public-cache", () => ({
  purgeExpertSurfaces: vi.fn(),
}));
vi.mock("@/lib/prisma", () => {
  const db: Record<string, unknown> = {
    certification: {
      findFirst: vi.fn(async ({ where }: { where: Partial<CertRow> }) =>
        where.id === mockCert.id && where.userId === mockCert.userId
          ? { ...mockCert }
          : null,
      ),
      updateMany: vi.fn(
        async ({
          where,
          data,
        }: {
          where: Partial<CertRow>;
          data: Partial<CertRow>;
        }) => {
          if (mockHooks.moveBeforeWrite) {
            mockCert.fileStoragePath = mockHooks.moveBeforeWrite;
            mockHooks.moveBeforeWrite = null;
          }
          if (mockCert.fileStoragePath !== where.fileStoragePath) {
            return { count: 0 };
          }
          Object.assign(mockCert, data);
          if (mockHooks.failAfterWrite) {
            mockHooks.failAfterWrite = false;
            throw new Error("Connection terminated unexpectedly");
          }
          return { count: 1 };
        },
      ),
    },
    expertProfile: {
      findUnique: vi.fn(async function () {
        return { id: "cp1" };
      }),
    },
    user: {
      findUnique: vi.fn(async function () {
        return { erasedAt: null };
      }),
    },
    // The owner is not erased: the share lock finds the user's row.
    $queryRaw: vi.fn(async () => [{ id: "u1" }]),
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(db)),
  };
  return { __esModule: true, default: db };
});

import { FileRouteError } from "@/lib/documents/api-error";
import {
  commitCertificateFile,
  createCertificateUpload,
} from "@/lib/profiles/certificate-file";

const commit = (storagePath: string) =>
  commitCertificateFile("u1", "c1", {
    originalName: "aws.pdf",
    mimeType: "application/pdf",
    storagePath,
  });
const staged = (grant: string) =>
  fakeStorage.has("upload-staging", `documents/${grant}`);
const codeOf = (promise: Promise<unknown>) =>
  promise.then(
    () => "ok",
    (error: unknown) =>
      error instanceof FileRouteError ? error.code : String(error),
  );

/** Signs a grant and puts `bytes` where its link points; returns the grant. */
async function upload(bytes: Uint8Array = PDF_BYTES): Promise<string> {
  const { storagePath } = await createCertificateUpload("u1", "c1", {
    originalName: "aws.pdf",
    mimeType: "application/pdf",
    fileSize: bytes.length,
  });
  fakeStorage.put("upload-staging", `documents/${storagePath}`, bytes);
  return storagePath;
}

beforeEach(() => {
  fakeStorage.reset();
  Object.assign(mockCert, {
    fileStoragePath: null,
    fileOriginalName: null,
    fileMimeType: null,
    fileSize: null,
  });
  mockHooks.failAfterWrite = false;
  mockHooks.moveBeforeWrite = null;
  vi.spyOn(globalThis, "fetch").mockImplementation(fakeStorage.fetch);
});
afterEach(() => vi.restoreAllMocks());

describe("the private claim", () => {
  it("publishes the checked bytes when the staged object is replaced between the check and the publish", async () => {
    const grant = await upload();
    fakeStorage.hooks.afterRead = () => {
      fakeStorage.hooks.afterRead = null;
      fakeStorage.objects.delete(`upload-staging/documents/${grant}`);
      fakeStorage.put("upload-staging", `documents/${grant}`, EXE_BYTES);
    };
    expect(await codeOf(commit(grant))).toBe("ok");
    expect(
      fakeStorage.objects.get(`documents/${mockCert.fileStoragePath}`),
    ).toEqual(PDF_BYTES);
  });

  it("deletes the claim after a success", async () => {
    const grant = await upload();
    expect(await codeOf(commit(grant))).toBe("ok");
    expect(claimCopies()).toHaveLength(1);
    expect(claimsLeft()).toEqual([]);
    expect(staged(grant)).toBe(false);
  });

  it("deletes the claim and the staged object after a refusal", async () => {
    const grant = await upload(EXE_BYTES);
    expect(await codeOf(commit(grant))).toBe("UNSUPPORTED_FILE_TYPE");
    expect(claimCopies()).toHaveLength(1);
    expect(claimsLeft()).toEqual([]);
    expect(staged(grant)).toBe(false);
  });

  it("deletes the claim and keeps the staged object after a failed publish", async () => {
    const grant = await upload();
    fakeStorage.hooks.failCopy = (to) => to.startsWith("documents/");
    expect(await codeOf(commit(grant))).toBe("STORAGE_UNAVAILABLE");
    expect(claimCopies()).toHaveLength(1);
    expect(claimsLeft()).toEqual([]);
    expect(staged(grant)).toBe(true);
    expect(mockCert.fileStoragePath).toBeNull();
  });

  it("answers a claim copy that cannot be made as an unavailable staged object", async () => {
    const grant = await upload();
    fakeStorage.hooks.failCopy = (to) => to.startsWith("upload-staging/");
    expect(await codeOf(commit(grant))).toBe("STORAGE_UNAVAILABLE");
    expect(staged(grant)).toBe(true);
    expect(fakeStorage.keys("documents")).toEqual([]);
  });

  it("refuses a claim key as a commit path before any storage call", async () => {
    const grant = await upload();
    fakeStorage.hooks.failCopy = (to) => to.startsWith("documents/");
    await codeOf(commit(grant));
    const [claim] = claimCopies();
    expect(claim).toBeDefined();
    const claimPath = claim!.slice("upload-staging/documents/".length);
    fakeStorage.put("upload-staging", `documents/${claimPath}`, PDF_BYTES);
    fakeStorage.hooks.failCopy = false;
    fakeStorage.calls.length = 0;
    expect(await codeOf(commit(claimPath))).toBe("INVALID_INPUT");
    expect(fakeStorage.calls).toEqual([]);
  });

  it("answers a replay of the grant the row holds before any storage call", async () => {
    const grant = await upload();
    await commit(grant);
    fakeStorage.calls.length = 0;
    expect(await codeOf(commit(grant))).toBe("ok");
    expect(fakeStorage.calls).toEqual([]);
  });
});

describe("a lost acknowledgement", () => {
  it("keeps the saved file and the staged object, and the retry answers success with the file", async () => {
    const grant = await upload();
    mockHooks.failAfterWrite = true;
    expect(await codeOf(commit(grant))).toMatch(/Connection terminated/);
    expect(fakeStorage.has("documents", mockCert.fileStoragePath!)).toBe(true);
    expect(staged(grant)).toBe(true);
    await expect(commit(grant)).resolves.toMatchObject({
      originalName: "aws.pdf",
    });
    expect(fakeStorage.has("documents", mockCert.fileStoragePath!)).toBe(true);
  });

  it("a compare-and-swap that matched no row deletes only its copy and keeps the staged object", async () => {
    const grant = await upload();
    const other = "certifications/u1/c1/other.pdf";
    fakeStorage.put("documents", other, PDF_BYTES);
    mockHooks.moveBeforeWrite = other;
    expect(await codeOf(commit(grant))).toBe("SUPERSEDED");
    expect(fakeStorage.keys("documents")).toEqual([other]);
    expect(staged(grant)).toBe(true);
  });
});
