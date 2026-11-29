import { NextResponse } from "next/server";

import { documentUploadUrlLimiter } from "@/lib/rate-limit";
import { reportSentryError } from "@/lib/observability/report";
import { createImageUpload } from "@/lib/storage/image-upload";
import {
  imageUploadError,
  readImageRequest,
} from "@/lib/storage/image-upload-access";
import { ImageUploadUrlRequestSchema } from "@/lib/storage/image-upload-policy";

/** Mints a signed upload URL for one public image after the target's authoriser admits the caller. */
export async function POST(request: Request) {
  try {
    const read = await readImageRequest(
      request,
      ImageUploadUrlRequestSchema,
      documentUploadUrlLimiter,
    );
    if (!read.ok) return read.response;
    const { body, owner } = read;

    const minted = await createImageUpload(owner, {
      mimeType: body.mimeType,
      sizeBytes: body.sizeBytes,
    });
    if (!minted.ok) return imageUploadError(minted.code, owner.target);
    return NextResponse.json(
      {
        path: minted.path,
        signedUrl: minted.signedUrl,
        token: minted.token,
        mimeType: minted.mimeType,
      },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (error) {
    reportSentryError(error, { subsystem: "storage", op: "image.upload-url" });
    return imageUploadError("SERVER_ERROR");
  }
}
