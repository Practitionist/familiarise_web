import { NextResponse, type NextRequest } from "next/server";

import {
  answerFileRoute,
  fileApiError,
  parseJsonBody,
} from "@/lib/documents/api-error";
import { presignPartsBodySchema } from "@/lib/storage/multipart-contract";
import {
  partCountOf,
  presignUploadParts,
} from "@/lib/storage/multipart-upload";
import { authorizeAssetUpload } from "@/lib/digital-products/upload-session";

/** Presigned PUT URLs (one hour each) for up to 20 parts of a product file's OPEN, unexpired session. */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ productId: string; assetId: string }> },
) {
  return answerFileRoute(async () => {
    const auth = await authorizeAssetUpload(params);
    if ("response" in auth) return auth.response;
    const { upload } = auth;
    const { partNumbers } = await parseJsonBody(req, presignPartsBodySchema);
    const now = new Date();
    if (upload.status !== "OPEN") return fileApiError("UPLOAD_CLOSED");
    if (upload.expiresAt <= now) return fileApiError("UPLOAD_EXPIRED");
    if (partNumbers.some((n) => n > partCountOf(upload))) {
      return fileApiError("INVALID_INPUT");
    }
    return NextResponse.json(
      { parts: presignUploadParts(upload, partNumbers, now) },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  }, "digital-products");
}
