import "server-only";

import { z } from "zod";

import { fileApiError } from "@/lib/documents/api-error";
import prisma from "@/lib/prisma";
import { applyRateLimit, digitalProductUploadLimiter } from "@/lib/rate-limit";
import {
  findProductAssetUpload,
  type UploadSession,
} from "@/lib/storage/multipart-upload";
import { requireProductManager } from "@/lib/digital-products/creator";

const idSchema = z.string().min(1).max(64);

/**
 * The owner's multipart session of one product file, named by the route's
 * product and asset; anyone else's, a recording session or a single-PUT file
 * reads as not found.
 */
export async function authorizeAssetUpload(
  params: Promise<{ productId: string; assetId: string }>,
): Promise<
  | { upload: UploadSession; productId: string; assetId: string }
  | { response: Response }
> {
  const raw = await params;
  const productId = idSchema.safeParse(raw.productId);
  const assetId = idSchema.safeParse(raw.assetId);
  if (!productId.success || !assetId.success) {
    return { response: fileApiError("NOT_FOUND") };
  }
  const owned = await requireProductManager(productId.data);
  if (!owned.ok) return { response: owned.error };
  const limited = await applyRateLimit(
    digitalProductUploadLimiter,
    owned.userId,
  );
  if (limited) return { response: limited };
  const upload = await findProductAssetUpload(prisma, {
    assetId: assetId.data,
    productId: productId.data,
    owner: {
      consultantProfileId: owned.product.consultantProfileId,
      organizationId: owned.product.organizationId,
    },
  });
  if (!upload) return { response: fileApiError("NOT_FOUND") };
  return { upload, productId: productId.data, assetId: assetId.data };
}
