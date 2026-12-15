import { NextResponse, type NextRequest } from "next/server";

import { answerFileRoute, fileApiError } from "@/lib/documents/api-error";
import { completeUpload } from "@/lib/storage/multipart-upload";
import { authorizeOwnUpload } from "@/lib/stream/recording-upload-route";

/** Checks R2's part list against the declared size, assembles the object and moves the session to ASSEMBLED. */
export async function POST(
  _req: NextRequest,
  { params }: { params: Promise<{ uploadId: string }> },
) {
  return answerFileRoute(async () => {
    const auth = await authorizeOwnUpload(params);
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
  }, "stream");
}
