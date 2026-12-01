/**
 * DELETE /api/digital-products/[productId]/assets/[assetId] — remove a file.
 * A verified file is superseded (object kept 30 days) and its in-flight
 * replacements are rejected; an unverified one is deleted outright. A sold or
 * published product keeps its last verified file.
 */
import { NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { deleteR2Object } from "@/lib/storage/r2-client";
import {
  abortProductAssetUploads,
  releaseUploadStorage,
} from "@/lib/storage/multipart-upload";
import {
  jsonError,
  requireProductManager,
} from "@/lib/digital-products/creator";
import { digitalProductsBucket } from "@/lib/digital-products/storage";
import { lockDigitalProductRow } from "@/lib/digital-products/product-lock";

type RouteParams = { params: Promise<{ productId: string; assetId: string }> };

const UPLOAD_SELECT = {
  select: { id: true, storageKey: true, r2UploadId: true },
} as const;

/** Deletes a retired upload's object, aborting its multipart upload first when it has one; true once R2 confirms. */
async function releaseRetired(
  bucket: string,
  row: {
    storageKey: string;
    multipartUpload: {
      id: string;
      storageKey: string;
      r2UploadId: string;
    } | null;
  },
): Promise<boolean> {
  if (row.multipartUpload) {
    const failures = await releaseUploadStorage([row.multipartUpload], {
      bucket,
    });
    return failures.length === 0;
  }
  const removed = await deleteR2Object({ key: row.storageKey, bucket }).catch(
    () => ({ success: false }),
  );
  return removed.success;
}

export async function DELETE(_request: Request, { params }: RouteParams) {
  const { productId, assetId } = await params;
  const owned = await requireProductManager(productId);
  if (!owned.ok) return owned.error;

  const asset = await prisma.digitalProductAsset.findFirst({
    where: { id: assetId, productId },
    select: {
      id: true,
      status: true,
      storageKey: true,
      lineageId: true,
      multipartUpload: UPLOAD_SELECT,
    },
  });
  if (!asset) return jsonError(404, "NOT_FOUND", "File not found");

  if (asset.status === "PENDING" || asset.status === "REJECTED") {
    // Retire a PENDING row and close its upload session together, before touching R2,
    // so neither a racing commit nor another part can reach it afterwards.
    const settled = await prisma.$transaction(async (tx) => {
      if (asset.status === "PENDING") {
        const retired = await tx.digitalProductAsset.updateMany({
          where: { id: asset.id, status: "PENDING" },
          data: { status: "REJECTED", rejectReason: "REMOVED" },
        });
        if (retired.count === 0) {
          const now = await tx.digitalProductAsset.findUnique({
            where: { id: asset.id },
            select: { status: true },
          });
          if (now?.status !== "REJECTED") return now?.status ?? "REJECTED";
        }
      }
      if (asset.multipartUpload) {
        await abortProductAssetUploads(tx, [asset.id]);
      }
      return null;
    });
    if (settled) {
      return NextResponse.json({ data: { id: asset.id, status: settled } });
    }
    const removed = await releaseRetired(digitalProductsBucket(), asset);
    // The row names the key until the object is gone; the storage sweep retries a failure.
    if (!removed) {
      return NextResponse.json({ data: { id: asset.id, status: "REJECTED" } });
    }
    await prisma.digitalProductAsset.deleteMany({
      where: { id: asset.id, status: "REJECTED" },
    });
    return NextResponse.json({ data: { id: asset.id, deleted: true } });
  }
  if (asset.status !== "VERIFIED") {
    return NextResponse.json({ data: { id: asset.id, status: asset.status } });
  }

  const removed = await prisma.$transaction(async (tx) => {
    await lockDigitalProductRow(tx, productId);
    const current = await tx.digitalProduct.findUnique({
      where: { id: productId },
      select: { status: true },
    });
    const others = await tx.digitalProductAsset.count({
      where: { productId, status: "VERIFIED", id: { not: asset.id } },
    });
    if (others === 0) {
      // Buyers keep delivery whatever the status; withdrawing sold content is an admin takedown.
      const sold = await tx.digitalProductPurchase.findFirst({
        where: { productId, status: "SUCCEEDED" },
        select: { id: true },
      });
      if (sold) return "SOLD" as const;
      if (current?.status === "PUBLISHED") return "LIVE" as const;
    }
    const superseded = await tx.digitalProductAsset.updateMany({
      where: { id: asset.id, status: "VERIFIED" },
      data: { status: "SUPERSEDED", supersededAt: new Date() },
    });
    if (superseded.count === 0) return { retired: [] };
    // Retire in-flight replacements before any R2 delete, so none becomes current later.
    const pending = await tx.digitalProductAsset.findMany({
      where: { lineageId: asset.lineageId, status: "PENDING" },
      select: { id: true, storageKey: true, multipartUpload: UPLOAD_SELECT },
    });
    const pendingIds = pending.map((p) => p.id);
    await tx.digitalProductAsset.updateMany({
      where: { id: { in: pendingIds }, status: "PENDING" },
      data: { status: "REJECTED", rejectReason: "LINEAGE_DELETED" },
    });
    if (pending.some((p) => p.multipartUpload)) {
      await abortProductAssetUploads(tx, pendingIds);
    }
    return { retired: pending };
  });
  if (removed === "SOLD") {
    return jsonError(
      409,
      "LAST_PURCHASED_FILE",
      "Buyers own this product, so its last file stays; replace it instead",
    );
  }
  if (removed === "LIVE") {
    return jsonError(
      409,
      "LAST_FILE",
      "A published product needs at least one file; archive it first",
    );
  }
  // A failed delete leaves the REJECTED row naming its key for the storage sweep.
  const bucket = digitalProductsBucket();
  const results = await Promise.all(
    removed.retired.map((p) => releaseRetired(bucket, p)),
  );
  const clearedIds = removed.retired
    .filter((_, i) => results[i])
    .map((p) => p.id);
  if (clearedIds.length > 0) {
    await prisma.digitalProductAsset.deleteMany({
      where: { id: { in: clearedIds }, status: "REJECTED" },
    });
  }
  return NextResponse.json({ data: { id: asset.id, status: "SUPERSEDED" } });
}
