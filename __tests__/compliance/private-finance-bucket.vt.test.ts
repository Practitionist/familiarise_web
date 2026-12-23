/**
 * @vitest-environment node
 */

/**
 * #1354 — the `org-invoices` bucket had never been created on the live Supabase
 * project, so the quarterly TDS return export died with `Bucket not found` and
 * the org invoice PDF route carried the same latent failure. These pins hold
 * the three properties the fix depends on: it creates the bucket only when it
 * is genuinely missing, it no-ops when the bucket is already there, and every
 * upload goes through the check so no writer can reintroduce the outage.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const mockGetBucket = vi.hoisted(() => vi.fn());
const mockCreateBucket = vi.hoisted(() => vi.fn());
const mockUpload = vi.hoisted(() => vi.fn());
const mockList = vi.hoisted(() => vi.fn());
const mockDownload = vi.hoisted(() => vi.fn());

// Relative, not `@/`: jest.mock does not resolve the tsconfig alias here, so an
// aliased specifier registers against a path the module under test never loads.
vi.mock("../../lib/supabase-storage-core", () => ({
  supabaseAdmin: {
    storage: {
      getBucket: (...a: unknown[]) => mockGetBucket(...a),
      createBucket: (...a: unknown[]) => mockCreateBucket(...a),
      from: () => ({
        upload: (...a: unknown[]) => mockUpload(...a),
        list: (...a: unknown[]) => mockList(...a),
        download: (...a: unknown[]) => mockDownload(...a),
      }),
    },
  },
}));

/** The memo lives at module scope, so each case needs a fresh module registry. */
async function freshModule() {
  vi.resetModules();
  return import("../../lib/storage/private-finance-object");
}

beforeEach(() => {
  mockGetBucket.mockReset();
  mockCreateBucket
    .mockReset()
    .mockResolvedValue({ data: { name: "org-invoices" } });
  mockUpload.mockReset().mockResolvedValue({ error: null });
});

describe("ensurePrivateFinanceBucket", () => {
  it("creates the bucket private, once, when getBucket reports it missing", async () => {
    mockGetBucket.mockResolvedValue({
      data: null,
      error: { message: "not found" },
    });
    const { ensurePrivateFinanceBucket } = await freshModule();

    await ensurePrivateFinanceBucket();
    await ensurePrivateFinanceBucket();

    expect(mockCreateBucket).toHaveBeenCalledTimes(1);
    expect(mockCreateBucket).toHaveBeenCalledWith("org-invoices", {
      public: false,
      fileSizeLimit: 25 * 1024 * 1024,
    });
    // Memoized: the second call skips the existence round trip entirely.
    expect(mockGetBucket).toHaveBeenCalledTimes(1);
  });

  it("no-ops when the bucket already exists", async () => {
    mockGetBucket.mockResolvedValue({
      data: { name: "org-invoices" },
      error: null,
    });
    const { ensurePrivateFinanceBucket } = await freshModule();

    await ensurePrivateFinanceBucket();
    await ensurePrivateFinanceBucket();

    expect(mockCreateBucket).not.toHaveBeenCalled();
    expect(mockGetBucket).toHaveBeenCalledTimes(1);
  });

  it("treats a lost create race as success, since the bucket now exists", async () => {
    mockGetBucket
      .mockResolvedValueOnce({ data: null, error: { message: "not found" } })
      .mockResolvedValueOnce({ data: { name: "org-invoices" }, error: null });
    mockCreateBucket.mockResolvedValue({ error: { message: "Duplicate" } });
    const { ensurePrivateFinanceBucket } = await freshModule();

    await expect(ensurePrivateFinanceBucket()).resolves.toBeUndefined();
  });

  it("does not memoize a rejection, so a transient failure is retried", async () => {
    mockGetBucket.mockResolvedValue({
      data: null,
      error: { message: "not found" },
    });
    mockCreateBucket
      .mockResolvedValueOnce({ error: { message: "boom" } })
      .mockResolvedValueOnce({ data: { name: "org-invoices" } });
    const { ensurePrivateFinanceBucket } = await freshModule();

    await expect(ensurePrivateFinanceBucket()).rejects.toThrow(
      /Failed to create bucket org-invoices/,
    );
    await expect(ensurePrivateFinanceBucket()).resolves.toBeUndefined();
  });
});

describe("uploadPrivateFinanceObject", () => {
  it("provisions the bucket before writing", async () => {
    const order: string[] = [];
    mockGetBucket.mockImplementation(() => {
      order.push("getBucket");
      return Promise.resolve({ data: null, error: { message: "not found" } });
    });
    mockCreateBucket.mockImplementation(() => {
      order.push("createBucket");
      return Promise.resolve({ data: { name: "org-invoices" } });
    });
    mockUpload.mockImplementation(() => {
      order.push("upload");
      return Promise.resolve({ error: null });
    });
    const { uploadPrivateFinanceObject } = await freshModule();

    await uploadPrivateFinanceObject({
      storagePath: "compliance/tds/2026-27-Q2.csv",
      body: Buffer.from("a,b\n"),
      contentType: "text/csv",
    });

    expect(order).toEqual(["getBucket", "createBucket", "upload"]);
  });
});

describe("readPrivateFinanceObject", () => {
  const PATH = "compliance/tds/2026-27-Q2.records.json";

  it("answers the stored bytes, null for no object, and throws when storage fails", async () => {
    const { readPrivateFinanceObject } = await freshModule();
    mockList.mockResolvedValue({
      data: [{ name: "2026-27-Q2.records.json" }],
      error: null,
    });
    mockDownload.mockResolvedValueOnce({
      data: { arrayBuffer: async () => new TextEncoder().encode("{}").buffer },
      error: null,
    });
    expect((await readPrivateFinanceObject(PATH))?.toString("utf8")).toBe("{}");

    mockDownload.mockResolvedValueOnce({
      data: null,
      error: { message: "down" },
    });
    await expect(readPrivateFinanceObject(PATH)).rejects.toThrow(/down/);

    mockList.mockResolvedValue({ data: [], error: null });
    expect(await readPrivateFinanceObject(PATH)).toBeNull();
    expect(mockDownload).toHaveBeenCalledTimes(2);
  });
});
