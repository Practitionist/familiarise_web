/**
 * The recorded earlier price on real Postgres: the publish route records the
 * publication price, a cut through the PATCH transaction body records the new
 * one, and the public readers strike the earlier price through. Two edits from
 * one earlier price cannot both commit.
 */
import { expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";

const mockSession = vi.hoisted(() => ({ expertProfileId: "" }));
vi.mock("server-only", () => ({}));
vi.mock("react", async () => ({
  ...(await vi.importActual<typeof import("react")>("react")),
  cache: <T>(fn: T) => fn,
}));
vi.mock("next/cache", () => ({
  unstable_cache: <T>(fn: T) => fn,
  revalidatePath: vi.fn(),
  revalidateTag: vi.fn(),
}));
vi.mock("../../lib/auth-helpers", () => ({
  requireApiAuth: async () => ({
    session: {
      user: {
        id: "u_db",
        expertProfileId: mockSession.expertProfileId,
      },
    },
  }),
  requireOrgAccess: async () => ({
    error: new Response(null, { status: 403 }),
  }),
}));

import prisma, { type Tx } from "../../lib/prisma";
import { seedHost } from "./booking/harness";
import { POST as publishRoute } from "../../app/api/digital-products/[productId]/publish/route";
import { writeListingEditTx } from "../../lib/digital-products/price-history";
import {
  getConsultantDigitalProducts,
  getPublicDigitalProductBySlug,
  listPublicDigitalProducts,
} from "../../lib/data/digital-products-public";
import { parseProductsQuery } from "../../lib/explore/products-query";

const DAY = 86_400_000;

async function seedDraft() {
  const host = await seedHost();
  mockSession.expertProfileId = host.expertProfileId;
  const product = await prisma.digitalProduct.create({
    data: {
      expertProfileId: host.expertProfileId,
      title: "Recorded price guide",
      slug: `db-tier-${randomUUID()}`,
      description: "A product for the database tier.",
      category: "DOCUMENT",
      pricePaise: 550_000,
      assets: {
        create: {
          storageKey: `products/${randomUUID()}.pdf`,
          originalName: "guide.pdf",
          mimeType: "application/pdf",
          sizeBytes: BigInt(1024),
          status: "VERIFIED",
        },
      },
    },
    select: { id: true, slug: true },
  });
  return { ...product, expertProfileId: host.expertProfileId };
}

const history = async (productId: string) =>
  (
    await prisma.digitalProductPriceChange.findMany({
      where: { productId },
      orderBy: { effectiveFrom: "asc" },
      select: { pricePaise: true, effectiveFrom: true },
    })
  ).map(({ pricePaise, effectiveFrom }) => ({ pricePaise, effectiveFrom }));

/** The transaction client, with `during` run after its product read and before the read returns. */
function afterRead(tx: Tx, during: () => Promise<unknown>): Tx {
  const product = new Proxy(tx.digitalProduct, {
    get(target, key, receiver) {
      if (key !== "findUniqueOrThrow")
        return Reflect.get(target, key, receiver);
      return async (
        args: Parameters<Tx["digitalProduct"]["findUniqueOrThrow"]>[0],
      ) => {
        const read = await target.findUniqueOrThrow(args);
        await during();
        return read;
      };
    },
  });
  return new Proxy(tx, {
    get: (target, key, receiver) =>
      key === "digitalProduct" ? product : Reflect.get(target, key, receiver),
  });
}

it("strikes the publication price through on the cards and the page after a cut", async () => {
  const product = await seedDraft();
  const params = { params: Promise.resolve({ productId: product.id }) };
  expect((await publishRoute(new Request("http://x"), params)).status).toBe(
    200,
  );
  const { publishedAt } = await prisma.digitalProduct.findUniqueOrThrow({
    where: { id: product.id },
    select: { publishedAt: true },
  });
  expect(await history(product.id)).toEqual([
    { pricePaise: 550_000, effectiveFrom: publishedAt },
  ]);

  // 31 days on sale, written directly.
  const longAgo = new Date(Date.now() - 31 * DAY);
  await prisma.digitalProduct.update({
    where: { id: product.id },
    data: { publishedAt: longAgo },
  });
  await prisma.digitalProductPriceChange.updateMany({
    where: { productId: product.id },
    data: { effectiveFrom: longAgo },
  });

  await expect(
    prisma.$transaction((tx) =>
      writeListingEditTx(tx, product.id, { pricePaise: 200_000 }, new Date()),
    ),
  ).resolves.toBe(true);
  expect((await history(product.id)).map((r) => r.pricePaise)).toEqual([
    550_000, 200_000,
  ]);

  const [card] = await getConsultantDigitalProducts(product.expertProfileId);
  const cutAt = (await history(product.id))[1].effectiveFrom.getTime();
  expect(card).toMatchObject({
    id: product.id,
    pricePaise: 200_000,
    struckPricePaise: 550_000,
    struckUntil: new Date(cutAt + 30 * DAY).toISOString(),
  });
  expect(card).not.toHaveProperty("priceChanges");
  expect(card).not.toHaveProperty("publishedAt");
  const listed = await listPublicDigitalProducts(
    parseProductsQuery({ q: "Recorded price guide" }),
  );
  expect(listed.items.find((i) => i.id === product.id)).toMatchObject({
    pricePaise: 200_000,
    struckPricePaise: 550_000,
  });
  await expect(
    getPublicDigitalProductBySlug(product.slug),
  ).resolves.toMatchObject({ pricePaise: 200_000, struckPricePaise: 550_000 });
});

it("records a baseline for a product published before price history, and lets one of two concurrent edits commit", async () => {
  const product = await seedDraft();
  const longAgo = new Date(Date.now() - 40 * DAY);
  await prisma.digitalProduct.update({
    where: { id: product.id },
    data: { status: "PUBLISHED", publishedAt: longAgo },
  });

  // The second edit reads ₹5,500 and waits while the first commits its cut from ₹5,500.
  let first: boolean | null = null;
  const second = await prisma.$transaction((tx) =>
    writeListingEditTx(
      afterRead(tx, async () => {
        first = await prisma.$transaction((other) =>
          writeListingEditTx(
            other,
            product.id,
            { pricePaise: 200_000 },
            new Date(),
          ),
        );
      }),
      product.id,
      { pricePaise: 300_000 },
      new Date(),
    ),
  );
  expect([first, second]).toEqual([true, false]);
  const rows = await history(product.id);
  const { pricePaise } = await prisma.digitalProduct.findUniqueOrThrow({
    where: { id: product.id },
    select: { pricePaise: true },
  });
  expect(rows.map((r) => r.pricePaise)).toEqual([550_000, pricePaise]);
  // The baseline is first seen at the edit, one millisecond before the new price.
  expect(rows[0].effectiveFrom.getTime()).toBe(
    rows[1].effectiveFrom.getTime() - 1,
  );
});

it("shows a product published before price history no earlier price until its recorded prices span 30 days", async () => {
  // Sold at ₹500 within the last 30 days and raised to ₹900, all before prices were recorded.
  const product = await seedDraft();
  await prisma.digitalProduct.update({
    where: { id: product.id },
    data: {
      status: "PUBLISHED",
      publishedAt: new Date(Date.now() - 40 * DAY),
      pricePaise: 90_000,
    },
  });
  const cut = (pricePaise: number) =>
    prisma.$transaction((tx) =>
      writeListingEditTx(tx, product.id, { pricePaise }, new Date()),
    );
  const shown = async () => {
    const [card] = await getConsultantDigitalProducts(product.expertProfileId);
    const page = await getPublicDigitalProductBySlug(product.slug);
    return [card.struckPricePaise, page?.struckPricePaise];
  };

  await expect(cut(70_000)).resolves.toBe(true);
  expect(await shown()).toEqual([null, null]);

  // 31 days later, written directly: a cut to ₹600 strikes ₹700.
  const recorded = await prisma.digitalProductPriceChange.findMany({
    where: { productId: product.id },
    select: { id: true, effectiveFrom: true },
  });
  for (const r of recorded) {
    await prisma.digitalProductPriceChange.update({
      where: { id: r.id },
      data: { effectiveFrom: new Date(r.effectiveFrom.getTime() - 31 * DAY) },
    });
  }
  await expect(cut(60_000)).resolves.toBe(true);
  expect(await shown()).toEqual([70_000, 70_000]);
});
