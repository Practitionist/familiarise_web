/**
 * @vitest-environment node
 */

/**
 * A product file is written once and inspected as one object version: the
 * PUT is signed create-only, every inspection read is ETag-fenced, versions
 * are allocated per lineage under the product row lock, an older version never
 * becomes current after a newer one, and the caps hold under concurrency.
 */
import { beforeEach, expect, it, vi } from "vitest";
vi.mock("../../lib/auth-helpers", () => ({
  requireApiAuth: async () => ({
    session: { user: { id: "u_1", expertProfileId: "cp_1" } },
  }),
}));

// Every r2-client call is a jest.fn: the signer and the R2 requests run as in production over the
// mocked global fetch and the fake endpoint set below, and the multipart calls are stubbed.
const mockR2Calls = vi.hoisted(() => ({
  createMultipart: vi.fn(async () => "up_1"),
  abortMultipart: vi.fn(async function () {
    return { success: true };
  }),
}));
vi.mock("../../lib/storage/r2-client", async () => {
  const actual = await vi.importActual<
    typeof import("../../lib/storage/r2-client")
  >("../../lib/storage/r2-client");
  return {
    ...actual,
    createR2PresignedPutUrl: vi.fn(actual.createR2PresignedPutUrl),
    headR2Object: vi.fn(actual.headR2Object),
    getR2ObjectRange: vi.fn(actual.getR2ObjectRange),
    deleteR2Object: vi.fn(actual.deleteR2Object),
    createR2MultipartUpload: () => mockR2Calls.createMultipart(),
    abortR2MultipartUpload: () => mockR2Calls.abortMultipart(),
    createR2PresignedUploadPartUrl: vi.fn(() => "https://r2/part"),
    listR2MultipartParts: vi.fn(async () => []),
    completeR2MultipartUpload: vi.fn(async () => undefined),
    listR2Keys: vi.fn(async function () {
      return {
        keys: [],
        truncated: false,
        objects: [],
      };
    }),
  };
});

interface Asset {
  id: string;
  productId: string;
  lineageId: string;
  storageKey: string;
  mimeType: string;
  sizeBytes: number;
  order: number;
  version: number;
  status: string;
  rejectReason?: string;
  purgedAt?: Date | null;
  multipartUpload?: {
    id: string;
    storageKey: string;
    r2UploadId: string;
  } | null;
}
const mockAssets: Asset[] = vi.hoisted(() => []);
const mockLocks: string[] = vi.hoisted(() => []);
/** Writes to the asset and its upload session, each marked with whether a transaction ran it. */
const mockWrites: string[] = vi.hoisted(() => []);
const mockTx = vi.hoisted(() => ({ open: false }));
const mockProduct = vi.hoisted(() => ({
  id: "dp_1",
  expertProfileId: "cp_1",
  organizationId: null,
  organization: null,
  slug: "guide-1",
  status: "DRAFT",
  category: "TEMPLATE",
  takenDownAt: null,
}));

type Where = Record<string, unknown>;
function mockMatches(row: Asset, where: Where): boolean {
  return Object.entries(where).every(([key, cond]) => {
    const value = row[key as keyof Asset];
    if (cond === null) return value === null || value === undefined;
    if (cond && typeof cond === "object") {
      const c = cond as {
        in?: unknown[];
        not?: unknown;
        gt?: number;
        lt?: number;
      };
      if (c.in) return c.in.includes(value);
      if (c.not !== undefined) return value !== c.not;
      if (c.gt !== undefined) return Number(value) > c.gt;
      if (c.lt !== undefined) return Number(value) < c.lt;
    }
    return value === cond;
  });
}

vi.mock("../../lib/prisma", () => {
  const asset = {
    findMany: async ({
      where,
      orderBy,
      skip = 0,
    }: {
      where: Where;
      orderBy?: { version: "desc" };
      skip?: number;
    }) => {
      const hits = mockAssets.filter((a) => mockMatches(a, where));
      if (orderBy) hits.sort((a, b) => b.version - a.version);
      return hits.slice(skip);
    },
    findFirst: async ({
      where,
      orderBy,
    }: {
      where: Where;
      orderBy?: { order: "desc" };
    }) => {
      const hits = mockAssets.filter((a) => mockMatches(a, where));
      if (orderBy) hits.sort((a, b) => b.order - a.order);
      return hits[0] ?? null;
    },
    aggregate: async ({ where }: { where: Where }) => ({
      _max: {
        version:
          Math.max(
            0,
            ...mockAssets
              .filter((a) => mockMatches(a, where))
              .map((a) => a.version),
          ) || null,
      },
    }),
    create: async ({ data }: { data: Asset }) => {
      // Mirrors the (lineageId, version) unique.
      if (
        mockAssets.some(
          (a) => a.lineageId === data.lineageId && a.version === data.version,
        )
      ) {
        throw new Error("P2002");
      }
      mockAssets.push({ ...data });
      return data;
    },
    updateMany: async ({
      where,
      data,
    }: {
      where: Where;
      data: Partial<Asset>;
    }) => {
      const hits = mockAssets.filter((a) => mockMatches(a, where));
      for (const hit of hits) Object.assign(hit, data);
      mockWrites.push(
        `asset:${String(data.status)}${mockTx.open ? "@tx" : ""}`,
      );
      return { count: hits.length };
    },
    count: async ({ where }: { where: Where }) =>
      mockAssets.filter((a) => mockMatches(a, where)).length,
    deleteMany: async ({ where }: { where: Where }) => {
      const kept = mockAssets.filter((a) => !mockMatches(a, where));
      const count = mockAssets.length - kept.length;
      mockAssets.splice(0, mockAssets.length, ...kept);
      return { count };
    },
  };
  const digitalProduct = {
    findFirst: async () => mockProduct,
    findUnique: async () => mockProduct,
  };
  let queue: Promise<unknown> = Promise.resolve();
  const multipartUpload = {
    create: async ({ data }: { data: Record<string, unknown> }) => ({
      ...data,
      id: "mu_1",
      rejectReason: null,
      recordingId: null,
      createdAt: new Date(),
    }),
    updateMany: async () => {
      mockWrites.push(`session:aborted${mockTx.open ? "@tx" : ""}`);
      return { count: 0 };
    },
  };
  const tx = {
    digitalProductAsset: asset,
    digitalProduct,
    multipartUpload,
    // Unsold, so removing a draft's last file is allowed.
    digitalProductPurchase: { findFirst: async () => null },
    $executeRaw: async (sql: TemplateStringsArray, id: string) => {
      mockLocks.push(`${sql.join("?")}|${id}`);
      return 1;
    },
  };
  return {
    __esModule: true,
    default: {
      digitalProductAsset: asset,
      digitalProduct,
      multipartUpload,
      // One product row lock: transactions on it run one after another.
      $transaction: (cb: (t: typeof tx) => Promise<unknown>) => {
        const run = queue.then(async () => {
          mockTx.open = true;
          try {
            return await cb(tx);
          } finally {
            mockTx.open = false;
          }
        });
        queue = run.catch(() => undefined);
        return run;
      },
    },
  };
});

import {
  reservePendingAsset,
  uploadRefusalResponse,
} from "../../lib/digital-products/creator";
import { verifyDigitalProductAsset } from "../../lib/digital-products/verify-asset";
import { createR2PresignedPutUrl } from "../../lib/storage/r2-client";
import { DELETE as removeFile } from "../../app/api/digital-products/[productId]/assets/[assetId]/route";

const product = {
  id: "dp_1",
  expertProfileId: "cp_1",
  organizationId: null,
  organization: null,
  slug: "guide-1",
  status: "DRAFT" as const,
  category: "TEMPLATE" as const,
  takenDownAt: null,
};
const MB = 1024 * 1024;
const fetchMock = vi.fn();

beforeEach(() => {
  mockProduct.category = "TEMPLATE";
  mockAssets.length = 0;
  mockLocks.length = 0;
  mockWrites.length = 0;
  fetchMock.mockReset();
  global.fetch = fetchMock;
  Object.assign(process.env, {
    R2_S3_ENDPOINT: "https://acct.r2.cloudflarestorage.com",
    R2_ACCESS_KEY_ID: "key",
    R2_SECRET_ACCESS_KEY: "secret",
    R2_DIGITAL_PRODUCTS_BUCKET: "digital-products",
  });
});

// Every R2 read sees a 10-byte object whose body matches its extension.
function mockR2() {
  fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
    if (init.method === "HEAD") {
      return new Response(null, {
        status: 200,
        headers: { "content-length": "10", etag: '"e"' },
      });
    }
    if (init.method === "DELETE") return new Response(null, { status: 204 });
    const body = url.includes(".pdf") ? "%PDF-1.4\n\n" : "plain text";
    return new Response(Uint8Array.from(Buffer.from(body)), { status: 206 });
  });
}

function seedVerified(): Asset {
  const row: Asset = {
    id: "as_1",
    productId: "dp_1",
    lineageId: "lin_1",
    storageKey: "products/dp_1/lin_1/as_1.pdf",
    mimeType: "application/pdf",
    sizeBytes: 10,
    order: 0,
    version: 1,
    status: "VERIFIED",
  };
  mockAssets.push(row);
  return row;
}

it("signs the PUT create-only so a verified object can never be overwritten", async () => {
  const url = new URL(
    createR2PresignedPutUrl({
      key: "products/dp_1/lin/as.pdf",
      bucket: "digital-products",
      contentType: "application/pdf",
      contentLength: 10,
      expiresInSeconds: 900,
      createOnly: true,
    }),
  );
  expect(url.searchParams.get("X-Amz-SignedHeaders")).toBe(
    "content-length;content-type;host;if-none-match",
  );

  const reserved = await reservePendingAsset({
    product,
    uploadedById: "u_1",
    fileName: "a.pdf",
    mimeType: "application/pdf",
    sizeBytes: 10,
  });
  expect(
    reserved.ok && reserved.upload.kind === "single" && reserved.upload.headers,
  ).toEqual({
    "Content-Type": "application/pdf",
    "If-None-Match": "*",
  });
  expect(mockLocks[0]).toMatch(/FOR UPDATE\|dp_1$/);
});

it("fences every inspection read to the HEAD's ETag and leaves a mutated upload PENDING", async () => {
  seedVerified();
  const pending: Asset = {
    ...mockAssets[0],
    id: "as_2",
    storageKey: "products/dp_1/lin_1/as_2.pdf",
    version: 2,
    status: "PENDING",
  };
  mockAssets.push(pending);
  fetchMock
    .mockResolvedValueOnce(
      new Response(null, {
        status: 200,
        headers: { "content-length": "10", etag: '"e1"' },
      }),
    )
    .mockResolvedValueOnce(new Response(null, { status: 412 }));

  expect(await verifyDigitalProductAsset(pending)).toEqual({
    status: "CHANGED",
  });
  const [, rangedGet] = fetchMock.mock.calls[1];
  expect(rangedGet.headers["if-match"]).toBe('"e1"');
  expect(pending.status).toBe("PENDING");
  expect(mockAssets[0].status).toBe("VERIFIED");
});

it("versions concurrent different-MIME replacements per lineage, retries past a rejection, and never lets an older version win", async () => {
  seedVerified();
  const [pdf, txt] = await Promise.all([
    reservePendingAsset({
      product,
      uploadedById: "u_1",
      fileName: "v2.pdf",
      mimeType: "application/pdf",
      sizeBytes: 10,
      replacesAssetId: "as_1",
    }),
    reservePendingAsset({
      product,
      uploadedById: "u_1",
      fileName: "v2.txt",
      mimeType: "text/plain",
      sizeBytes: 10,
      replacesAssetId: "as_1",
    }),
  ]);
  expect(pdf.ok && txt.ok).toBe(true);
  const [v2, v3] = mockAssets.slice(1);
  expect([v2.version, v3.version]).toEqual([2, 3]);
  expect(v2.lineageId).toBe("lin_1");
  expect(v3.storageKey).toMatch(/^products\/dp_1\/lin_1\/[0-9a-f-]{36}\.txt$/);

  // v3 settles first; the older v2 then passes inspection but must not become current.
  mockR2();
  expect(await verifyDigitalProductAsset(v3)).toEqual({ status: "VERIFIED" });
  expect(mockAssets[0].status).toBe("SUPERSEDED");
  expect(await verifyDigitalProductAsset(v2)).toEqual({
    status: "REJECTED",
    reason: "NEWER_VERSION_EXISTS",
  });
  expect(v3.status).toBe("VERIFIED");

  // A rejected version never blocks the next replacement: it takes v4.
  const retry = await reservePendingAsset({
    product,
    uploadedById: "u_1",
    fileName: "v4.pdf",
    mimeType: "application/pdf",
    sizeBytes: 10,
    replacesAssetId: v3.id,
  });
  expect(retry.ok).toBe(true);
  expect(mockAssets.at(-1)?.version).toBe(4);
});

it("keeps only the current and the previous version's objects once a replacement verifies", async () => {
  const v1 = { ...seedVerified(), status: "SUPERSEDED" };
  mockAssets.splice(0, 1, v1);
  const at = (version: number, status: string): Asset => ({
    ...v1,
    id: `as_${version}`,
    storageKey: `products/dp_1/lin_1/as_${version}.pdf`,
    version,
    status,
  });
  const v2 = at(2, "VERIFIED");
  const v3 = at(3, "PENDING");
  mockAssets.push(v2, v3);
  mockR2();
  expect(await verifyDigitalProductAsset(v3)).toEqual({ status: "VERIFIED" });
  const deleted = fetchMock.mock.calls
    .filter(([, init]) => init.method === "DELETE")
    .map(([url]) => String(url));
  expect(deleted).toEqual([expect.stringContaining("as_1.pdf")]);
  expect(v1.purgedAt).toBeInstanceOf(Date);
  expect([v2.status, v2.purgedAt]).toEqual(["SUPERSEDED", undefined]);
});

it("holds the final file slot and the final bytes under the product lock", async () => {
  for (let i = 0; i < 19; i++) {
    mockAssets.push({
      id: `as_${i}`,
      productId: "dp_1",
      lineageId: `lin_${i}`,
      storageKey: `products/dp_1/lin_${i}/as_${i}.pdf`,
      mimeType: "application/pdf",
      sizeBytes: MB,
      order: i,
      version: 1,
      status: "VERIFIED",
    });
  }
  const file = {
    product,
    uploadedById: "u_1",
    fileName: "x.pdf",
    mimeType: "application/pdf" as const,
    sizeBytes: MB,
  };
  const slots = await Promise.all([
    reservePendingAsset(file),
    reservePendingAsset(file),
  ]);
  expect(slots.map((r) => (r.ok ? "ok" : r.refusal)).sort()).toEqual([
    "TOO_MANY_FILES",
    "ok",
  ]);
  const full = slots.find((r) => !r.ok);
  expect(
    full && !full.ok && (await uploadRefusalResponse(full).json()),
  ).toEqual(
    expect.objectContaining({ code: "TOO_MANY_FILES", limit: 20, current: 20 }),
  );

  mockAssets.length = 0;
  seedVerified().sizeBytes = 1024 * MB - 300 * MB;
  const big = {
    ...file,
    sizeBytes: 200 * MB,
    contentFingerprint: "c".repeat(64),
  };
  const bytes = await Promise.all([
    reservePendingAsset(big),
    reservePendingAsset(big),
  ]);
  expect(bytes.map((r) => (r.ok ? "ok" : r.refusal)).sort()).toEqual([
    "PRODUCT_TOO_LARGE",
    "ok",
  ]);
});

it("checks the category read under the lock, not the caller's earlier read", async () => {
  // A draft's switch to AUDIO commits after the route read TEMPLATE.
  mockProduct.category = "AUDIO";
  const refused = await reservePendingAsset({
    product,
    uploadedById: "u_1",
    fileName: "a.pdf",
    mimeType: "application/pdf",
    sizeBytes: 10,
  });
  expect(refused).toEqual({
    ok: false,
    refusal: "CATEGORY_MISMATCH",
    category: "AUDIO",
  });
  expect(mockAssets).toHaveLength(0);
});

it("never promotes a replacement once its lineage's current file is deleted", async () => {
  seedVerified();
  mockR2();
  await reservePendingAsset({
    product,
    uploadedById: "u_1",
    fileName: "v2.pdf",
    mimeType: "application/pdf",
    sizeBytes: 10,
    replacesAssetId: "as_1",
  });
  const v2 = { ...mockAssets[1] };
  const removed = await removeFile(new Request("http://localhost/x"), {
    params: Promise.resolve({ productId: "dp_1", assetId: "as_1" }),
  });
  expect((await removed.json()).data.status).toBe("SUPERSEDED");
  // The in-flight replacement was retired, its object deleted and its row cleared.
  expect(mockAssets.map((a) => [a.id, a.status])).toEqual([
    ["as_1", "SUPERSEDED"],
  ]);
  expect(await verifyDigitalProductAsset(v2)).toEqual({ status: "SETTLED" });

  // Any later version of the headless lineage is rejected, never made current.
  const v3: Asset = { ...v2, id: "as_3", version: 3, status: "PENDING" };
  mockAssets.push(v3);
  expect(await verifyDigitalProductAsset(v3)).toEqual({
    status: "REJECTED",
    reason: "LINEAGE_DELETED",
  });
});

it("retires a pending multipart file and aborts its upload session in one transaction", async () => {
  mockR2();
  mockAssets.push({
    id: "as_mp",
    productId: "dp_1",
    lineageId: "lin_mp",
    storageKey: "products/dp_1/lin_mp/as_mp.pdf",
    mimeType: "application/pdf",
    sizeBytes: 10,
    order: 0,
    version: 1,
    status: "PENDING",
    multipartUpload: {
      id: "mu_mp",
      storageKey: "products/dp_1/lin_mp/as_mp.pdf",
      r2UploadId: "u_mp",
    },
  });

  await removeFile(new Request("http://localhost/x"), {
    params: Promise.resolve({ productId: "dp_1", assetId: "as_mp" }),
  });

  expect(mockWrites.slice(0, 2)).toEqual([
    "asset:REJECTED@tx",
    "session:aborted@tx",
  ]);
});
