import { NextResponse } from "next/server";

import { documentCommitLimiter } from "@/lib/rate-limit";
import { reportSentryError } from "@/lib/observability/report";
import { commitImageUpload } from "@/lib/storage/image-upload";
import {
  imageUploadError,
  readImageRequest,
} from "@/lib/storage/image-upload-access";
import { ImageCommitRequestSchema } from "@/lib/storage/image-upload-policy";

/** Checks an uploaded image by its bytes and size, then makes it the target's current image. */
export async function POST(request: Request) {
  try {
    const read = await readImageRequest(
      request,
      ImageCommitRequestSchema,
      documentCommitLimiter,
    );
    if (!read.ok) return read.response;
    const { body, owner } = read;

    const committed = await commitImageUpload(owner, body.path);
    if (!committed.ok) return imageUploadError(committed.code, owner.target);
    return NextResponse.json(
      { url: committed.url },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (error) {
    reportSentryError(error, { subsystem: "storage", op: "image.commit" });
    return imageUploadError("SERVER_ERROR");
  }
}
