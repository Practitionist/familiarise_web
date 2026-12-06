/**
 * GET /api/digital-products/[productId]/assets/[assetId]/download — redirect
 * an entitled buyer (or the owner, or an operator) to a 300 s presigned R2
 * GET. A buyer's first download ends the no-questions refund window. A link
 * to a replaced version serves its file's current one; a browser following a
 * link to a removed file, or refused, is sent back with a notice. A video
 * downloads only when the expert allows it; otherwise it is played in the app.
 */
import { NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { isPrivileged, requireApiAuth } from "@/lib/auth-helpers";
import { viewerManagesProduct } from "@/lib/digital-products/creator";
import {
  applyRateLimit,
  digitalProductDownloadLimiter,
} from "@/lib/rate-limit";
import { createR2PresignedGetUrl } from "@/lib/storage/r2-client";
import {
  DIGITAL_PRODUCT_DOWNLOAD_URL_TTL_SECONDS,
  isDigitalProductVideo,
} from "@/lib/digital-products/constants";
import {
  attachmentDisposition,
  digitalProductsBucket,
} from "@/lib/digital-products/storage";
import { lineageDisplayNames } from "@/lib/digital-products/lineage";
import { goLibraryHref } from "@/lib/dashboard/go";
import {
  fileGone,
  productPageNotice,
  recordBuyerAccess,
  resolveDeliveredAsset,
} from "@/lib/digital-products/delivery";

type RouteParams = { params: Promise<{ productId: string; assetId: string }> };

export async function GET(request: Request, { params }: RouteParams) {
  const auth = await requireApiAuth();
  if (auth.error) return auth.error;
  const user = auth.session.user;
  const { productId, assetId } = await params;
  const browser = request.headers.get("accept")?.includes("text/html");
  const limited = await applyRateLimit(digitalProductDownloadLimiter, user.id);
  if (limited) {
    const back = browser
      ? await productPageNotice(request, productId, "too-many-downloads")
      : null;
    return back ?? limited;
  }

  const { requested, asset } = await resolveDeliveredAsset(productId, assetId);
  if (!asset) {
    return fileGone(request, productId, requested?.status === "SUPERSEDED");
  }
  const operator = isPrivileged(user.role);
  if (asset.product.takenDownAt && !operator) {
    // A taken-down product has no page for its buyers; the Library says why.
    if (browser) {
      return NextResponse.redirect(
        new URL(goLibraryHref("purchases"), request.url),
        303,
      );
    }
    return NextResponse.json(
      { error: "This product was taken down", code: "TAKEN_DOWN" },
      { status: 410 },
    );
  }
  // Checked before any access is recorded, for everyone: the file is played through the play route instead.
  if (
    isDigitalProductVideo(asset.mimeType) &&
    !asset.product.allowVideoDownload
  ) {
    if (browser) {
      const redirect = await productPageNotice(
        request,
        productId,
        "video-stream-only",
      );
      if (redirect) return redirect;
    }
    return NextResponse.json(
      {
        error:
          "The expert lets buyers watch this video in the app but not download it",
        code: "VIDEO_DOWNLOAD_DISABLED",
      },
      { status: 403 },
    );
  }

  // Saved under the name buyers see: the first version's stem, this version's extension.
  const nameOf = await lineageDisplayNames(prisma, [asset]);
  // Signed before access is recorded, so a signing failure leaves the refund window open.
  const url = createR2PresignedGetUrl({
    key: asset.storageKey,
    bucket: digitalProductsBucket(),
    expiresInSeconds: DIGITAL_PRODUCT_DOWNLOAD_URL_TTL_SECONDS,
    responseContentDisposition: attachmentDisposition(nameOf(asset)),
  });
  const isOwner = await viewerManagesProduct(user, asset.product);
  if (!isOwner && !operator) {
    const recorded = await recordBuyerAccess({
      productId,
      buyerId: user.id,
      assetId: asset.id,
      streamed: false,
      now: new Date(),
    });
    if (!recorded) {
      const back = browser
        ? await productPageNotice(request, productId, "not-entitled")
        : null;
      if (back) return back;
      return NextResponse.json(
        { error: "You do not own this product", code: "NOT_ENTITLED" },
        { status: 403 },
      );
    }
  }
  const response = NextResponse.redirect(url, 302);
  response.headers.set("Cache-Control", "no-store");
  return response;
}
