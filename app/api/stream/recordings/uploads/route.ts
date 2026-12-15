import { NextResponse, type NextRequest } from "next/server";

import {
  answerFileRoute,
  fileApiError,
  parseJsonBody,
} from "@/lib/documents/api-error";
import { openRecordingUpload } from "@/lib/stream/recording-upload";
import { openUploadBodySchema } from "@/lib/stream/recording-upload-contract";
import { authorizeUploadCaller } from "@/lib/stream/recording-upload-route";

/** Opens a host's upload of an ended session's recording: gates, the R2 upload and an OPEN session. */
export async function POST(req: NextRequest) {
  return answerFileRoute(async () => {
    const caller = await authorizeUploadCaller();
    if ("response" in caller) return caller.response;
    const body = await parseJsonBody(req, openUploadBodySchema);
    const outcome = await openRecordingUpload(body, caller.userId, new Date());
    switch (outcome.kind) {
      case "opened":
        return NextResponse.json(outcome.session, {
          status: 201,
          headers: { "Cache-Control": "private, no-store" },
        });
      case "not-found":
        return fileApiError("NOT_FOUND");
      case "unavailable":
        return fileApiError("STORAGE_UNAVAILABLE");
      case "refused":
        return fileApiError(outcome.code, {
          fields: outcome.uploadId ? { uploadId: outcome.uploadId } : {},
        });
    }
  }, "stream");
}
