/**
 * @jest-environment node
 */

/** Erasure retires an erased creator's files and keeps only the buyer rows a Payment holds. */
const mockKeys = new Set<string>();
const r2Delete = jest.fn(async ({ key }: { key: string }) => {
  mockKeys.delete(key);
  return { success: true };
});
const r2List = jest.fn(
  async ({ prefix, maxKeys }: { prefix: string; maxKeys: number }) => {
    const found = [...mockKeys].filter((key) => key.startsWith(prefix));
    return {
      keys: found.slice(0, maxKeys),
      truncated: found.length > maxKeys,
    };
  },
);
jest.mock("../../lib/storage/r2-client", () => ({
  deleteR2Object: (opts: { key: string }) => r2Delete(opts),
  listR2Keys: (opts: { prefix: string; maxKeys: number }) => r2List(opts),
}));
jest.mock("../../lib/observability/report", () => ({
  reportSentryError: jest.fn(),
}));

import {
  purgeErasedCreatorFiles,
  scrubDigitalProductsTx,
} from "../../lib/digital-products/erasure";
import type { Db, Tx } from "../../lib/prisma";

const updateMany = jest.fn(async () => ({ count: 1 }));
const deleteMany = jest.fn(async () => ({ count: 1 }));
const db = {
  digitalProduct: { updateMany, findMany: jest.fn(async () => [{ id: "p" }]) },
  digitalProductAsset: { updateMany, findMany: jest.fn(async () => []) },
  digitalProductDownload: { deleteMany },
  digitalProductPurchase: { deleteMany },
  digitalProductReport: { updateMany },
  digitalProductReview: { findMany: jest.fn(async () => []) },
};

const now = new Date();
const purge = (userId = "u1") =>
  purgeErasedCreatorFiles(db as unknown as Db, userId, now);

beforeEach(() => {
  jest.clearAllMocks();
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
    where: { reporterId: "u1" },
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
