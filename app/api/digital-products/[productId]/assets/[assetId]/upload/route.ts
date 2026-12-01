/**
 * GET    …/assets/[assetId]/upload — a product file's multipart session and,
 *        while OPEN, the part numbers R2 holds, for resume; one R2 no longer
 *        holds is settled first.
 * DELETE …/assets/[assetId]/upload — cancel it: the PENDING file is retired
 *        first, then the session is aborted and its R2 storage released.
 */
import { NextResponse, type NextRequest } from "next/server";

import { answerFileRoute, fileApiError } from "@/lib/documents/api-error";
import prisma from "@/lib/prisma";
import { cancelUpload, describeUpload } from "@/lib/storage/multipart-upload";
import { authorizeAssetUpload } from "@/lib/digital-products/upload-session";

type Params = { params: Promise<{ productId: string; assetId: string }> };

export async function GET(_req: NextRequest, { params }: Params) {
  return answerFileRoute(async () => {
    const auth = await authorizeAssetUpload(params);
    if ("response" in auth) return auth.response;
    const view = await describeUpload(auth.upload);
    if (!view) return fileApiError("NOT_FOUND");
    return NextResponse.json(view, {
      headers: { "Cache-Control": "private, no-store" },
    });
  }, "digital-products");
}

export async function DELETE(_req: NextRequest, { params }: Params) {
  return answerFileRoute(async () => {
    const auth = await authorizeAssetUpload(params);
    if ("response" in auth) return auth.response;
    const { productId, assetId } = auth;
    // Retired before R2 is touched, so a racing commit can no longer verify it.
    const retired = await prisma.digitalProductAsset.updateMany({
      where: { id: assetId, productId, status: "PENDING" },
      data: { status: "REJECTED", rejectReason: "REMOVED" },
    });
    if (retired.count === 0) {
      const now = await prisma.digitalProductAsset.findUnique({
        where: { id: assetId },
        select: { status: true },
      });
      if (now?.status !== "REJECTED") return fileApiError("UPLOAD_CLOSED");
    }
    const outcome = await cancelUpload(auth.upload);
    if (outcome === "closed") return fileApiError("UPLOAD_CLOSED");
    // The row names the key until R2 confirms; the storage sweep retries an unreleased one.
    if (outcome === "aborted") {
      await prisma.digitalProductAsset.deleteMany({
        where: { id: assetId, status: "REJECTED" },
      });
    }
    return NextResponse.json({ status: "ABORTED" });
  }, "digital-products");
}
