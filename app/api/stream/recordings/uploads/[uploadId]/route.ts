import { NextResponse, type NextRequest } from "next/server";

import { answerFileRoute, fileApiError } from "@/lib/documents/api-error";
import { cancelUpload, describeUpload } from "@/lib/storage/multipart-upload";
import { authorizeOwnUpload } from "@/lib/stream/recording-upload-route";

type Params = { params: Promise<{ uploadId: string }> };

/** The upload's status as R2 and the row now stand and, while OPEN, the part numbers R2 holds, for resume. */
export async function GET(_req: NextRequest, { params }: Params) {
  return answerFileRoute(async () => {
    const auth = await authorizeOwnUpload(params);
    if ("response" in auth) return auth.response;
    const view = await describeUpload(auth.upload);
    if (!view) return fileApiError("NOT_FOUND");
    return NextResponse.json(view, {
      headers: { "Cache-Control": "private, no-store" },
    });
  }, "stream");
}

/** Cancels the upload: CAS to ABORTED, then the R2 upload and any object are discarded. */
export async function DELETE(_req: NextRequest, { params }: Params) {
  return answerFileRoute(async () => {
    const auth = await authorizeOwnUpload(params);
    if ("response" in auth) return auth.response;
    if ((await cancelUpload(auth.upload)) === "closed") {
      return fileApiError("UPLOAD_CLOSED");
    }
    return NextResponse.json({ status: "ABORTED" });
  }, "stream");
}
