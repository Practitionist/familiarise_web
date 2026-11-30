/**
 * GET /api/digital-products/[productId]/assets/[assetId]/play — an inline
 * presigned GET for one video, for an entitled buyer (or the owner, or an
 * operator), lasting long enough to watch it through. The same entitlement
 * lock as download: a buyer's first play ends the no-questions refund window,
 * and a streamed grant is recorded at most once per file in 24 hours.
 */
import { NextResponse } from "next/server";
import { isPrivileged, requireApiAuth } from "@/lib/auth-helpers";
import { viewerManagesProduct } from "@/lib/digital-products/creator";
import {
  applyRateLimit,
  digitalProductDownloadLimiter,
} from "@/lib/rate-limit";
import { createR2PresignedGetUrl } from "@/lib/storage/r2-client";
import { playbackUrlTtlSeconds } from "@/lib/stream/recording-storage";
import { isDigitalProductVideo } from "@/lib/digital-products/constants";
import { digitalProductsBucket } from "@/lib/digital-products/storage";
import {
  fileGone,
  recordBuyerAccess,
  resolveDeliveredAsset,
} from "@/lib/digital-products/delivery";
import type { AssetPlayback } from "@/schemas/digital-products";

type RouteParams = { params: Promise<{ productId: string; assetId: string }> };

export async function GET(request: Request, { params }: RouteParams) {
  const auth = await requireApiAuth();
  if (auth.error) return auth.error;
  const user = auth.session.user;
  const limited = await applyRateLimit(digitalProductDownloadLimiter, user.id);
  if (limited) return limited;

  const { productId, assetId } = await params;
  const { requested, asset } = await resolveDeliveredAsset(productId, assetId);
  if (!asset) {
    return fileGone(request, productId, requested?.status === "SUPERSEDED");
  }
  if (!isDigitalProductVideo(asset.mimeType)) {
    return NextResponse.json(
      { error: "Only video files can be played", code: "NOT_PLAYABLE" },
      { status: 409 },
    );
  }
  const operator = isPrivileged(user.role);
  if (asset.product.takenDownAt && !operator) {
    return NextResponse.json(
      { error: "This product was taken down", code: "TAKEN_DOWN" },
      { status: 410 },
    );
  }

  const now = new Date();
  // Signed before access is recorded, so a signing failure leaves the refund window open.
  const ttlSeconds = playbackUrlTtlSeconds(
    asset.durationSeconds === null ? null : asset.durationSeconds / 60,
  );
  const body: AssetPlayback = {
    url: createR2PresignedGetUrl({
      key: asset.storageKey,
      bucket: digitalProductsBucket(),
      expiresInSeconds: ttlSeconds,
      now,
      responseContentDisposition: "inline",
    }),
    expiresAt: new Date(now.getTime() + ttlSeconds * 1000).toISOString(),
  };
  const isOwner = await viewerManagesProduct(user, asset.product);
  if (!isOwner && !operator) {
    const recorded = await recordBuyerAccess({
      productId,
      buyerId: user.id,
      assetId: asset.id,
      streamed: true,
      now,
    });
    if (!recorded) {
      return NextResponse.json(
        { error: "You do not own this product", code: "NOT_ENTITLED" },
        { status: 403 },
      );
    }
  }
  return NextResponse.json(body, { headers: { "Cache-Control": "no-store" } });
}
