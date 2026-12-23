/**
 * @vitest-environment node
 */

/** Erasure retires an erased creator's files and keeps only the buyer rows a Payment holds. */
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from "vitest";
const mockKeys = vi.hoisted(() => new Set<string>());
const deleteKey = vi.hoisted(() => async ({ key }: { key: string }) => {
  mockKeys.delete(key);
  return { success: true };
});
const r2Delete = vi.hoisted(() => vi.fn(deleteKey));
type ListArgs = { prefix: string; maxKeys: number; startAfter?: string };
const r2List = vi.hoisted(() =>
  vi.fn(async ({ prefix, maxKeys, startAfter = "" }: ListArgs) => {
    const found = [...mockKeys]
      .filter((key) => key.startsWith(prefix) && key > startAfter)
      .sort((a, b) => (a < b ? -1 : 1));
    return {
      keys: found.slice(0, maxKeys),
      truncated: found.length > maxKeys,
    };
  }),
);
vi.mock("../../lib/storage/r2-client", async () => ({
  ...(await vi.importActual<typeof import("../../lib/storage/r2-client")>(
    "../../lib/storage/r2-client",
  )),
  deleteR2Object: (opts: { key: string }) => r2Delete(opts),
  listR2Keys: (opts: ListArgs) => r2List(opts),
}));
vi.mock("../../lib/observability/report", () => ({
  reportSentryError: vi.fn(),
}));

import {
  purgeErasedCreatorFiles,
  scrubDigitalProductsTx,
} from "../../lib/digital-products/erasure";
import type { Db, Tx } from "../../lib/prisma";

const updateMany = vi.fn(async function () {
  return { count: 1 };
});
const deleteMany = vi.fn(async function () {
  return { count: 1 };
});
const db = {
  digitalProduct: { updateMany, findMany: vi.fn(async () => [{ id: "p" }]) },
  digitalProductAsset: {
    updateMany,
    findMany: vi.fn(async () => []),
    count: vi.fn(async () => 0),
  },
  digitalProductDownload: { deleteMany },
  digitalProductPurchase: { deleteMany },
  digitalProductReport: { updateMany },
  digitalProductReview: { findMany: vi.fn(async () => []) },
};

const now = new Date();
const purge = (userId = "u1") =>
  purgeErasedCreatorFiles(db as unknown as Db, userId, now);

beforeEach(() => {
  vi.clearAllMocks();
  mockKeys.clear();
  process.env.R2_DIGITAL_PRODUCTS_BUCKET = "digital-products";
});

it("archives the creator's products, drops the buyer's unpaid rows and purges files", async () => {
  await scrubDigitalProductsTx(db as unknown as Tx, "u1", now);
  expect(deleteMany).toHaveBeenCalledWith({
    where: {
      buyerId: "u1",
      paymentId: null,
      OR: [{ amountPaise: 0 }, { status: "FAILED" }],
    },
  });
  expect(updateMany).toHaveBeenCalledWith({
    where: { reporterId: "u1", resolvedAt: { not: null } },
    data: { reason: "[erased]" },
  });

  mockKeys.add("products/p/a1/v1.pdf");
  await expect(purge()).resolves.toEqual([]);
  expect(r2Delete).toHaveBeenCalledWith({
    key: "products/p/a1/v1.pdf",
    bucket: "digital-products",
  });
  expect(updateMany).toHaveBeenLastCalledWith({
    where: { productId: "p", purgedAt: null },
    data: { purgedAt: now },
  });
});

it("deletes an object that landed after its row was stamped purged, however late the check runs", async () => {
  await purge();
  mockKeys.add("products/p/a1/late.pdf").add("products/other/a2/v1.pdf");

  await expect(purge()).resolves.toEqual([]);

  expect([...mockKeys]).toEqual(["products/other/a2/v1.pdf"]);
});

it("empties a product past the first page of its listing in one call", async () => {
  for (let i = 0; i < 1001; i++) mockKeys.add(`products/p/l/${i}.pdf`);

  await expect(purge()).resolves.toEqual([]);

  expect(mockKeys.size).toBe(0);
});

it.each([["a refusal"], ["an error"]])(
  "tries every other file when R2 answers %s for one, then reports it as owed",
  async (how) => {
    for (let i = 0; i < 600; i++) mockKeys.add(`products/p/l/${i}.pdf`);
    const stuck = "products/p/l/0.pdf";
    const remove = async ({ key }: { key: string }) => {
      if (key === stuck) {
        if (how === "an error") throw new Error("503");
        return { success: false, error: "403" };
      }
      mockKeys.delete(key);
      return { success: true };
    };
    r2Delete.mockImplementation(remove as never);
    try {
      await expect(purge()).resolves.toHaveLength(1);
    } finally {
      r2Delete.mockImplementation(deleteKey);
    }

    expect([...mockKeys]).toEqual([stuck]);
  },
);

describe("when R2 says the bucket does not exist", () => {
  let fetched: MockInstance;
  beforeEach(async () => {
    const { listR2Keys } = await vi.importActual<
      typeof import("../../lib/storage/r2-client")
    >("../../lib/storage/r2-client");
    for (const [name, value] of Object.entries({
      R2_S3_ENDPOINT: "https://r2.test",
      R2_BUCKET: "recordings",
      R2_ACCESS_KEY_ID: "id",
      R2_SECRET_ACCESS_KEY: "secret",
    })) {
      process.env[name] = value;
    }
    fetched = vi.spyOn(globalThis, "fetch").mockImplementation(
      async () =>
        new Response("<Error><Code>NoSuchBucket</Code></Error>", {
          status: 404,
        }),
    );
    r2List.mockImplementationOnce(listR2Keys);
  });
  afterEach(() => fetched.mockRestore());

  it("counts a product no file was ever added to as empty", async () => {
    await expect(purge()).resolves.toEqual([]);

    expect(fetched).toHaveBeenCalledTimes(1);
  });

  it("keeps a product with any file on record owed, purged rows included, and stamps nothing", async () => {
    db.digitalProductAsset.count.mockResolvedValueOnce(1);

    await expect(purge()).resolves.toHaveLength(1);

    expect(db.digitalProductAsset.count).toHaveBeenCalledWith({
      where: { productId: "p" },
    });
    expect(updateMany).not.toHaveBeenCalled();
  });
});

it.each([
  [
    "R2 refuses a delete",
    () => r2Delete.mockRejectedValueOnce(new Error("503")),
  ],
  ["R2 cannot be listed", () => r2List.mockRejectedValueOnce(new Error("503"))],
  [
    "the bucket is not configured",
    () => {
      delete process.env.R2_DIGITAL_PRODUCTS_BUCKET;
    },
  ],
])(
  "reports the files as owed and stamps nothing when %s",
  async (_why, arrange) => {
    mockKeys.add("products/p/a1/v1.pdf");
    arrange();

    await expect(purge()).resolves.toEqual([
      "digital-products: product files not fully deleted; re-run erasure",
    ]);
    expect(updateMany).not.toHaveBeenCalled();
  },
);

it("never reaches an organisation's products: every product filter is on the consultant owner", async () => {
  await scrubDigitalProductsTx(db as unknown as Tx, "u_member", now);
  await purge("u_member");

  // An organisation's product has no consultantProfile, so no filter below can match it.
  const ownProducts = { expertProfile: { userId: "u_member" } };
  expect(db.digitalProduct.findMany).toHaveBeenCalledWith(
    expect.objectContaining({
      where: { ...ownProducts, status: { not: "ARCHIVED" } },
    }),
  );
  expect(updateMany).toHaveBeenCalledWith({
    where: { ...ownProducts, status: { not: "ARCHIVED" } },
    data: { status: "ARCHIVED", archivedAt: now },
  });
  expect(updateMany).toHaveBeenCalledWith({
    where: {
      product: ownProducts,
      status: { in: ["PENDING", "VERIFIED"] },
    },
    data: { status: "SUPERSEDED", supersededAt: now },
  });
  expect(db.digitalProduct.findMany).toHaveBeenCalledWith({
    where: ownProducts,
    select: { id: true },
  });
  const productFilters = db.digitalProduct.findMany.mock.calls.map((call) =>
    JSON.stringify(call),
  );
  expect(productFilters.some((f) => f.includes("organization"))).toBe(false);
});
