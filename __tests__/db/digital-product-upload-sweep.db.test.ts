/**
 * The digital products storage sweep's selection on real Postgres: a PENDING
 * file R2 assembled waits its own window from assembly for the seller's
 * verify, an abandoned one is cleared with its session, an upload completed
 * after the selection is not claimed, and an erased creator's SUPERSEDED file
 * keeps its row while its unfinished session goes.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";

const mockAborted: string[] = vi.hoisted(() => []);
const mockDeleted: string[] = vi.hoisted(() => []);
/** Keys whose upload R2 completed: the object is there at the file's size. */
const mockCompleted = vi.hoisted(() => new Set<string>());
/** Runs as the sweep's abort of this key reaches R2, after its first listing. */
const mockBeforeAbort = vi.hoisted(
  () => new Map<string, () => Promise<unknown>>(),
);
vi.mock("../../lib/storage/r2-client", () => {
  class R2NoSuchUploadError extends Error {}
  return {
    R2NoSuchUploadError,
    abortR2MultipartUpload: async (o: { key: string; uploadId: string }) => {
      await mockBeforeAbort.get(o.key)?.();
      mockAborted.push(o.uploadId);
      return { success: true };
    },
    deleteR2Object: async (o: { key: string }) => {
      mockDeleted.push(o.key);
      return { success: true };
    },
    listR2Keys: async () => ({ keys: [], truncated: false, objects: [] }),
    // R2 holds every expired upload unfinished until it is aborted or completed.
    listR2MultipartParts: async (o: { key: string; uploadId: string }) => {
      if (mockAborted.includes(o.uploadId) || mockCompleted.has(o.key)) {
        throw new R2NoSuchUploadError(o.key);
      }
      return [];
    },
    headR2Object: async (o: { key: string }) =>
      mockCompleted.has(o.key) ? { contentLength: 3 * 16 * 1024 * 1024 } : null,
  };
});
vi.mock("../../lib/observability/report", () => ({
  reportSentryError: vi.fn(),
}));

import prisma from "../../lib/prisma";
import { reconcileDigitalProductStorage } from "../../lib/digital-products/storage-sweep";
import { seedHost } from "./booking/harness";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const PART = 16 * 1024 * 1024;
const ago = (ms: number) => new Date(Date.now() - ms);

async function seedProduct() {
  const host = await seedHost();
  return prisma.digitalProduct.create({
    data: {
      expertProfileId: host.expertProfileId,
      title: "Database tier product",
      slug: `db-tier-${randomUUID()}`,
      description: "A product for the database tier.",
      category: "VIDEO",
      pricePaise: BigInt(0),
    },
  });
}

/** A file reserved `createdAgo`, with a multipart session last changed `changedAgo` when `session` is given. */
async function seedFile(
  productId: string,
  over: {
    status: "PENDING" | "SUPERSEDED";
    createdAgo: number;
    session?: { status: "OPEN" | "ASSEMBLED" | "DONE"; changedAgo: number };
  },
) {
  const asset = await prisma.digitalProductAsset.create({
    data: {
      productId,
      storageKey: `products/${productId}/${randomUUID()}.mp4`,
      originalName: "lesson.mp4",
      mimeType: "video/mp4",
      sizeBytes: BigInt(3 * PART),
      status: over.status,
      createdAt: ago(over.createdAgo),
    },
  });
  if (!over.session) return { asset, session: null };
  const session = await prisma.multipartUpload.create({
    data: {
      purpose: "PRODUCT_ASSET",
      status: over.session.status,
      storageKey: asset.storageKey,
      r2UploadId: `r2-upload-${randomUUID()}`,
      sizeBytes: BigInt(3 * PART),
      partSizeBytes: PART,
      originalName: "lesson.mp4",
      productAssetId: asset.id,
      contentFingerprint: "0123456789abcdef".repeat(4),
      expiresAt: ago(over.createdAgo - DAY),
    },
  });
  await prisma.$executeRaw`UPDATE "MultipartUpload"
    SET "updatedAt" = ${ago(over.session.changedAgo)} WHERE id = ${session.id}`;
  return { asset, session };
}

const assetStatus = async (id: string) =>
  (
    await prisma.digitalProductAsset.findUnique({
      where: { id },
      select: { status: true },
    })
  )?.status ?? null;
const sessionStatus = async (id: string) =>
  (
    await prisma.multipartUpload.findUnique({
      where: { id },
      select: { status: true },
    })
  )?.status ?? null;

beforeEach(() => {
  mockAborted.length = 0;
  mockDeleted.length = 0;
  mockCompleted.clear();
  mockBeforeAbort.clear();
  process.env.R2_DIGITAL_PRODUCTS_BUCKET = "digital-products";
});

describe("reconcile-digital-product-storage selection", () => {
  it("leaves a file R2 assembled inside its window, and clears one past it and abandoned ones", async () => {
    const product = await seedProduct();
    const waiting = await seedFile(product.id, {
      status: "PENDING",
      createdAgo: 2 * DAY,
      session: { status: "ASSEMBLED", changedAgo: HOUR },
    });
    const lapsed = await seedFile(product.id, {
      status: "PENDING",
      createdAgo: 5 * DAY,
      session: { status: "ASSEMBLED", changedAgo: 4 * DAY },
    });
    const open = await seedFile(product.id, {
      status: "PENDING",
      createdAgo: 2 * DAY,
      session: { status: "OPEN", changedAgo: 2 * DAY },
    });
    const single = await seedFile(product.id, {
      status: "PENDING",
      createdAgo: 2 * DAY,
    });

    await reconcileDigitalProductStorage({ limit: 500 });

    expect(await assetStatus(waiting.asset.id)).toBe("PENDING");
    expect(await sessionStatus(waiting.session!.id)).toBe("ASSEMBLED");
    for (const cleared of [lapsed, open, single]) {
      expect(await assetStatus(cleared.asset.id)).toBeNull();
    }
    expect(await sessionStatus(lapsed.session!.id)).toBeNull();
    expect(await sessionStatus(open.session!.id)).toBeNull();
    expect(mockAborted).toEqual(
      expect.arrayContaining([
        lapsed.session!.r2UploadId,
        open.session!.r2UploadId,
      ]),
    );
    expect(mockAborted).not.toContain(waiting.session!.r2UploadId);
  });

  it("keeps a file whose upload completed between the read-back's listing and its abort, claiming and deleting nothing", async () => {
    const product = await seedProduct();
    const racing = await seedFile(product.id, {
      status: "PENDING",
      createdAgo: 2 * DAY,
      session: { status: "OPEN", changedAgo: 2 * DAY },
    });
    // The seller's complete commits at R2 and moves the row just before the sweep's abort arrives.
    mockBeforeAbort.set(racing.asset.storageKey, async () => {
      mockCompleted.add(racing.asset.storageKey);
      await prisma.multipartUpload.updateMany({
        where: { id: racing.session!.id, status: "OPEN" },
        data: { status: "ASSEMBLED" },
      });
    });

    await reconcileDigitalProductStorage({ limit: 500 });

    expect(await assetStatus(racing.asset.id)).toBe("PENDING");
    expect(await sessionStatus(racing.session!.id)).toBe("ASSEMBLED");
    // Only the read-back's abort, which R2 answers for a completed upload without effect.
    expect(
      mockAborted.filter((id) => id === racing.session!.r2UploadId),
    ).toHaveLength(1);
    expect(mockDeleted).not.toContain(racing.asset.storageKey);
  });

  it("aborts an erased creator's in-flight upload and drops its session, keeping the SUPERSEDED file", async () => {
    const product = await seedProduct();
    const erased = await seedFile(product.id, {
      status: "SUPERSEDED",
      createdAgo: 2 * DAY,
      session: { status: "OPEN", changedAgo: 2 * DAY },
    });
    const replaced = await seedFile(product.id, {
      status: "SUPERSEDED",
      createdAgo: 2 * DAY,
      session: { status: "DONE", changedAgo: 2 * DAY },
    });

    await reconcileDigitalProductStorage({ limit: 500 });

    expect(await assetStatus(erased.asset.id)).toBe("SUPERSEDED");
    expect(await sessionStatus(erased.session!.id)).toBeNull();
    expect(mockAborted).toContain(erased.session!.r2UploadId);
    expect(await assetStatus(replaced.asset.id)).toBe("SUPERSEDED");
    expect(await sessionStatus(replaced.session!.id)).toBe("DONE");
    expect(mockAborted).not.toContain(replaced.session!.r2UploadId);
  });
});
