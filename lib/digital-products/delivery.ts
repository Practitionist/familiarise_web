import "server-only";

import { NextResponse } from "next/server";
import type { Prisma } from "@prisma/client";

import prisma from "@/lib/prisma";

/**
 * What the download and play routes share: resolving a link's asset to its
 * file's current version, the removed-file answer, and the buyer's access
 * record taken under the purchase row lock.
 */

const DELIVERY_ASSET_SELECT = {
  id: true,
  lineageId: true,
  version: true,
  status: true,
  storageKey: true,
  originalName: true,
  mimeType: true,
  durationSeconds: true,
  product: {
    select: {
      consultantProfileId: true,
      organizationId: true,
      takenDownAt: true,
      allowVideoDownload: true,
    },
  },
} as const satisfies Prisma.DigitalProductAssetSelect;

/** A streamed grant is recorded at most once per purchase and file in this window. */
const STREAMED_RECORD_WINDOW_MS = 24 * 60 * 60 * 1000;

/** The link's asset, or its lineage's current VERIFIED version when it was replaced or purged. */
export async function resolveDeliveredAsset(
  productId: string,
  assetId: string,
) {
  const requested = await prisma.digitalProductAsset.findFirst({
    where: { id: assetId, productId },
    select: DELIVERY_ASSET_SELECT,
  });
  const asset =
    requested?.status === "VERIFIED"
      ? requested
      : requested
        ? await prisma.digitalProductAsset.findFirst({
            where: {
              productId,
              lineageId: requested.lineageId,
              status: "VERIFIED",
            },
            select: DELIVERY_ASSET_SELECT,
          })
        : null;
  return { requested, asset };
}

/** A browser navigation gets the product page with a notice; an API client keeps the JSON. */
export async function fileGone(
  request: Request,
  productId: string,
  removed: boolean,
): Promise<NextResponse> {
  if (request.headers.get("accept")?.includes("text/html")) {
    const redirect = await productPageNotice(
      request,
      productId,
      removed ? "file-removed" : "file-missing",
    );
    if (redirect) return redirect;
  }
  return removed
    ? NextResponse.json(
        { error: "The expert removed this file", code: "FILE_REMOVED" },
        { status: 410 },
      )
    : NextResponse.json(
        { error: "File not found", code: "NOT_FOUND" },
        { status: 404 },
      );
}

/** A 303 to the product page with `?notice=`; null when the product is gone. */
export async function productPageNotice(
  request: Request,
  productId: string,
  notice: string,
): Promise<NextResponse | null> {
  const product = await prisma.digitalProduct.findUnique({
    where: { id: productId },
    select: { slug: true },
  });
  if (!product) return null;
  return NextResponse.redirect(
    new URL(
      `/explore/products/${encodeURIComponent(product.slug)}?notice=${notice}`,
      request.url,
    ),
    303,
  );
}

/**
 * In one transaction: lock the buyer's SUCCEEDED purchase (`FOR UPDATE`; a
 * refund committed first leaves nothing to lock), stamp `firstDownloadedAt`
 * by CAS, and record the access. A download is recorded every time; a
 * streamed grant at most once per purchase and file in 24 hours. False when
 * the buyer holds no live purchase.
 */
export function recordBuyerAccess(input: {
  productId: string;
  buyerId: string;
  assetId: string;
  streamed: boolean;
  now: Date;
}): Promise<boolean> {
  const { productId, buyerId, assetId, streamed, now } = input;
  return prisma.$transaction(async (tx) => {
    const [entitlement] = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM "DigitalProductPurchase"
      WHERE "productId" = ${productId} AND "buyerId" = ${buyerId}
        AND status = 'SUCCEEDED'
      FOR UPDATE`;
    if (!entitlement) return false;
    // CAS: only the first download or play stamps the refund-window end.
    await tx.digitalProductPurchase.updateMany({
      where: {
        id: entitlement.id,
        status: "SUCCEEDED",
        firstDownloadedAt: null,
      },
      data: { firstDownloadedAt: now },
    });
    if (streamed) {
      // The purchase lock serialises concurrent plays, so this read decides alone.
      const recent = await tx.digitalProductDownload.findFirst({
        where: {
          purchaseId: entitlement.id,
          assetId,
          streamed: true,
          createdAt: {
            gt: new Date(now.getTime() - STREAMED_RECORD_WINDOW_MS),
          },
        },
        select: { id: true },
      });
      if (recent) return true;
    }
    await tx.digitalProductDownload.create({
      data: {
        purchaseId: entitlement.id,
        assetId,
        ...(streamed ? { streamed: true } : {}),
      },
    });
    return true;
  });
}
