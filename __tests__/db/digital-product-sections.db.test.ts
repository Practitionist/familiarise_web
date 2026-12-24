/**
 * The section routes on real Postgres: a file cannot be moved into another
 * product's section, a move carries the file's current version and its
 * replacement in flight, and deleting a section leaves its files in the product.
 */
import { expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import prisma from "../../lib/prisma";
import { seedHost } from "./booking/harness";

vi.mock("server-only", () => ({}));
const mockSession = vi.hoisted(() => ({
  user: { id: "", expertProfileId: "" },
}));
vi.mock("../../lib/auth-helpers", () => ({
  requireApiAuth: async () => ({ session: mockSession }),
}));
vi.mock("next/cache", () => ({
  revalidatePath: vi.fn(),
  revalidateTag: vi.fn(),
}));

import { DELETE as deleteSection } from "../../app/api/digital-products/[productId]/sections/[sectionId]/route";
import { PUT as moveFile } from "../../app/api/digital-products/[productId]/assets/[assetId]/section/route";
import { readBuyerFiles } from "../../lib/digital-products/buyer-files";

async function seedProduct(consultantProfileId: string) {
  const product = await prisma.digitalProduct.create({
    data: {
      expertProfileId: consultantProfileId,
      title: "Database tier product",
      slug: `db-tier-${randomUUID()}`,
      description: "A product for the database tier.",
      category: "DOCUMENT",
      pricePaise: BigInt(0),
    },
    select: { id: true },
  });
  const section = await prisma.digitalProductSection.create({
    data: { productId: product.id, title: "Week 1" },
    select: { id: true },
  });
  return { productId: product.id, sectionId: section.id };
}

function seedAsset(
  productId: string,
  data: { lineageId: string; version: number; status: "VERIFIED" | "PENDING" },
) {
  return prisma.digitalProductAsset.create({
    data: {
      productId,
      ...data,
      storageKey: `products/${productId}/${randomUUID()}.pdf`,
      originalName: "notes.pdf",
      mimeType: "application/pdf",
      sizeBytes: BigInt(1024),
    },
    select: { id: true },
  });
}

const sectionsOf = async (productId: string) =>
  (
    await prisma.digitalProductAsset.findMany({
      where: { productId },
      orderBy: { version: "asc" },
      select: { sectionId: true },
    })
  ).map((a) => a.sectionId);

const put = (sectionId: string | null) =>
  new Request("http://x", {
    method: "PUT",
    body: JSON.stringify({ sectionId }),
  });

it("moves a file only into its own product's sections, and a deleted section leaves its files", async () => {
  const host = await seedHost();
  mockSession.user = {
    id: host.userId,
    expertProfileId: host.expertProfileId,
  };
  const mine = await seedProduct(host.expertProfileId);
  const other = await seedProduct(host.expertProfileId);
  const lineageId = randomUUID();
  const current = await seedAsset(mine.productId, {
    lineageId,
    version: 1,
    status: "VERIFIED",
  });
  await seedAsset(mine.productId, { lineageId, version: 2, status: "PENDING" });
  const fileParams = {
    params: Promise.resolve({ productId: mine.productId, assetId: current.id }),
  };

  const foreign = await moveFile(put(other.sectionId), fileParams);
  expect(foreign.status).toBe(404);
  expect(await sectionsOf(mine.productId)).toEqual([null, null]);

  expect((await moveFile(put(mine.sectionId), fileParams)).status).toBe(200);
  expect(await sectionsOf(mine.productId)).toEqual([
    mine.sectionId,
    mine.sectionId,
  ]);
  // The buyer's read carries the file's section and the product's sections in one product read.
  const purchaseId = randomUUID();
  const view = (
    await readBuyerFiles([
      { id: purchaseId, productId: mine.productId, createdAt: new Date(0) },
    ])
  ).get(purchaseId);
  expect(view?.sections).toEqual([{ id: mine.sectionId, title: "Week 1" }]);
  expect(view?.files.map((f) => [f.id, f.sectionId])).toEqual([
    [current.id, mine.sectionId],
  ]);

  const deleted = await deleteSection(new Request("http://x"), {
    params: Promise.resolve({
      productId: mine.productId,
      sectionId: mine.sectionId,
    }),
  });
  expect(deleted.status).toBe(200);
  expect(
    await prisma.digitalProductSection.count({
      where: { id: mine.sectionId },
    }),
  ).toBe(0);
  expect(await sectionsOf(mine.productId)).toEqual([null, null]);
  expect(
    await prisma.digitalProductAsset.count({
      where: { productId: mine.productId },
    }),
  ).toBe(2);
}, 30_000);
