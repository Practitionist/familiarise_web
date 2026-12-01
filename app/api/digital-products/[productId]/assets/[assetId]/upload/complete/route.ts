import { NextResponse, type NextRequest } from "next/server";

import { answerFileRoute, fileApiError } from "@/lib/documents/api-error";
import { completeUpload } from "@/lib/storage/multipart-upload";
import { authorizeAssetUpload } from "@/lib/digital-products/upload-session";

/** Checks R2's part list against the declared size and assembles the object; the commit route then verifies it. */
export async function POST(
  _req: NextRequest,
  { params }: { params: Promise<{ productId: string; assetId: string }> },
) {
  return answerFileRoute(async () => {
    const auth = await authorizeAssetUpload(params);
    if ("response" in auth) return auth.response;
    const outcome = await completeUpload(auth.upload, new Date());
    switch (outcome.kind) {
      case "assembled":
        return NextResponse.json({ status: "ASSEMBLED" });
      case "incomplete":
        return fileApiError("UPLOAD_INCOMPLETE", {
          fields: { missingPartNumbers: outcome.missingPartNumbers },
        });
      case "expired":
        return fileApiError("UPLOAD_EXPIRED");
      case "closed":
        return fileApiError("UPLOAD_CLOSED");
    }
  }, "digital-products");
}
