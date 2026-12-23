import type { Db, Tx } from "@/lib/prisma";
import {
  deleteR2Object,
  listR2Keys,
  R2NoSuchBucketError,
} from "@/lib/storage/r2-client";
import { reportSentryError } from "@/lib/observability/report";
import { DIGITAL_PRODUCT_KEY_PREFIX } from "@/lib/digital-products/constants";
import { digitalProductsBucket } from "@/lib/digital-products/storage";
import { ERASED_SUPPORT_TEXT } from "@/lib/support/erasure";

/** Keys listed and deleted per round, and rounds per product before the rest is left to the next retry. */
const PURGE_PAGE = 500;
const PURGE_ROUNDS = 20;
const DELETE_CONCURRENCY = 10;
const R2_TIMEOUT_MS = 15_000;

/**
 * In the scrub transaction: take the erased creator's products off sale and
 * retire their files, and drop the erased buyer's download trail, free claims,
 * failed attempts and settled reports' text. Paid purchases stay with their Payment.
 * Answers the products it took off sale and those the user reviewed (their
 * reviews stay, under "Deleted user"), for the caller to purge after commit.
 */
export async function scrubDigitalProductsTx(
  tx: Tx,
  userId: string,
  now: Date,
): Promise<
  {
    expertProfileId: string | null;
    slug: string;
    organization?: { slug: string } | null;
  }[]
> {
  const ownProducts = { expertProfile: { userId } };
  const onSale = await tx.digitalProduct.findMany({
    where: { ...ownProducts, status: { not: "ARCHIVED" } },
    select: { expertProfileId: true, slug: true },
  });
  await tx.digitalProduct.updateMany({
    where: { ...ownProducts, status: { not: "ARCHIVED" } },
    data: { status: "ARCHIVED", archivedAt: now },
  });
  await tx.digitalProductAsset.updateMany({
    where: { product: ownProducts, status: { in: ["PENDING", "VERIFIED"] } },
    data: { status: "SUPERSEDED", supersededAt: now },
  });
  await tx.digitalProductDownload.deleteMany({
    where: { purchase: { buyerId: userId } },
  });
  await tx.digitalProductPurchase.deleteMany({
    where: {
      buyerId: userId,
      paymentId: null,
      OR: [{ amountPaise: 0 }, { status: "FAILED" }],
    },
  });
  // Written first, so a takedown under way lands before the next write or re-reads the erasure.
  await tx.digitalProductReport.updateMany({
    where: { reporterId: userId, resolvedAt: null },
    data: { resolvedAt: null },
  });
  await tx.digitalProductReport.updateMany({
    where: { reporterId: userId, resolvedAt: { not: null } },
    data: { reason: ERASED_SUPPORT_TEXT },
  });
  const reviewed = await tx.digitalProductReview.findMany({
    where: { buyerId: userId },
    select: {
      product: {
        select: {
          expertProfileId: true,
          slug: true,
          organization: { select: { slug: true } },
        },
      },
    },
  });
  return [...onSale, ...reviewed.map((r) => r.product)];
}

/**
 * Deletes every object a product has in R2; returns only once a fresh listing of its prefix is empty.
 * A `deadline` bounds every listing and delete, and the call rejects when it fires.
 */
export async function emptyProductPrefix(
  bucket: string,
  productId: string,
  deadline?: AbortSignal,
): Promise<void> {
  const prefix = `${DIGITAL_PRODUCT_KEY_PREFIX}${productId}/`;
  let refused: unknown;
  // Set only past a refused key, so every other key is still tried once.
  let startAfter: string | undefined;
  for (let round = 0; round < PURGE_ROUNDS; round++) {
    const { keys } = await listR2Keys({
      bucket,
      prefix,
      maxKeys: PURGE_PAGE,
      startAfter,
      signal: deadline ?? AbortSignal.timeout(R2_TIMEOUT_MS),
    });
    if (keys.length === 0) {
      if (refused) throw refused;
      return;
    }
    for (let i = 0; i < keys.length; i += DELETE_CONCURRENCY) {
      const deleted = await Promise.allSettled(
        keys
          .slice(i, i + DELETE_CONCURRENCY)
          .map((key) => deleteR2Object({ key, bucket, signal: deadline })),
      );
      for (const result of deleted) {
        if (result.status === "rejected") refused ??= result.reason;
        else if (!result.value.success) {
          refused ??= new Error(result.value.error ?? "R2 delete failed");
        }
      }
    }
    if (refused) startAfter = keys.at(-1);
  }
  throw refused ?? new Error("Product files remain after every purge round");
}

/**
 * After commit: empty each of the erased creator's product prefixes in R2 and stamp purgedAt. The
 * prefix is listed whatever the asset rows say, so a late upload is found however old its row is.
 * Idempotent; answers the failures for the erasure's vendor report.
 */
export async function purgeErasedCreatorFiles(
  prisma: Db,
  userId: string,
  now: Date,
): Promise<string[]> {
  const products = await prisma.digitalProduct.findMany({
    where: { expertProfile: { userId } },
    select: { id: true },
  });
  let failed = 0;
  let firstError: unknown;
  for (const product of products) {
    try {
      await emptyProductPrefix(digitalProductsBucket(), product.id).catch(
        async (error: unknown) => {
          if (!(error instanceof R2NoSuchBucketError)) throw error;
          // Any file row, purged or not, means a bucket was in use, so a missing one is misnamed.
          const recorded = await prisma.digitalProductAsset.count({
            where: { productId: product.id },
          });
          if (recorded > 0) throw error;
        },
      );
      await prisma.digitalProductAsset.updateMany({
        where: { productId: product.id, purgedAt: null },
        data: { purgedAt: now },
      });
    } catch (error) {
      failed += 1;
      firstError ??= error;
    }
  }
  if (failed === 0) return [];
  reportSentryError(firstError, {
    subsystem: "compliance",
    op: "scrubUser.purgeDigitalProductFiles",
    extra: { failed },
  });
  return ["digital-products: product files not fully deleted; re-run erasure"];
}
