/**
 * @jest-environment node
 */

/** Erasure retires an erased creator's files and keeps only the buyer rows a Payment holds. */
const r2Delete = jest.fn(async (_opts: { key: string }) => ({ success: true }));
jest.mock("../../lib/storage/r2-client", () => ({
  deleteR2Object: (opts: { key: string }) => r2Delete(opts),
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
  digitalProduct: { updateMany, findMany: jest.fn(async () => []) },
  digitalProductAsset: {
    updateMany,
    findMany: jest.fn(async () => [
      { id: "a1", storageKey: "products/p/a1/v1.pdf" },
    ]),
  },
  digitalProductDownload: { deleteMany },
  digitalProductPurchase: { deleteMany },
  digitalProductReport: { updateMany },
  digitalProductReview: { findMany: jest.fn(async () => []) },
};

it("archives the creator's products, drops the buyer's unpaid rows and purges files", async () => {
  process.env.R2_DIGITAL_PRODUCTS_BUCKET = "digital-products";
  const now = new Date();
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

  await expect(
    purgeErasedCreatorFiles(db as unknown as Db, "u1", now),
  ).resolves.toEqual([]);
  expect(r2Delete).toHaveBeenCalledWith({
    key: "products/p/a1/v1.pdf",
    bucket: "digital-products",
  });
  expect(updateMany).toHaveBeenLastCalledWith({
    where: { id: { in: ["a1"] }, purgedAt: null },
    data: { purgedAt: now },
  });
});

it("never reaches an organisation's products: every product filter is on the consultant owner", async () => {
  process.env.R2_DIGITAL_PRODUCTS_BUCKET = "digital-products";
  jest.clearAllMocks();
  const now = new Date();
  await scrubDigitalProductsTx(db as unknown as Tx, "u_member", now);
  await purgeErasedCreatorFiles(db as unknown as Db, "u_member", now);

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
  expect(db.digitalProductAsset.findMany).toHaveBeenCalledWith(
    expect.objectContaining({
      where: {
        product: ownProducts,
        // A file this new may have landed on its upload URL after an earlier delete.
        OR: [
          { purgedAt: null },
          { createdAt: { gte: new Date(now.getTime() - 24 * 3_600_000) } },
        ],
      },
    }),
  );
  const productFilters = [
    ...db.digitalProduct.findMany.mock.calls,
    ...db.digitalProductAsset.findMany.mock.calls,
  ].map((call) => JSON.stringify(call));
  expect(productFilters.some((f) => f.includes("organization"))).toBe(false);
});
