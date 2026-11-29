import { NextResponse, type NextRequest } from "next/server";

import { answerFileRoute, fileApiError } from "@/lib/documents/api-error";
import { verifyRecordingUpload } from "@/lib/stream/recording-upload";
import { authorizeOwnUpload } from "@/lib/stream/recording-upload-route";

/** Probes the assembled file and, when it passes the gates again, creates the recording. */
export async function POST(
  _req: NextRequest,
  { params }: { params: Promise<{ uploadId: string }> },
) {
  return answerFileRoute(async () => {
    const auth = await authorizeOwnUpload(params);
    if ("response" in auth) return auth.response;
    const outcome = await verifyRecordingUpload(
      auth.upload,
      auth.userId,
      new Date(),
    );
    switch (outcome.kind) {
      case "done":
        return NextResponse.json({
          status: "DONE",
          recordingId: outcome.recordingId,
        });
      case "rejected":
        return NextResponse.json({
          status: "REJECTED",
          reason: outcome.reason,
        });
      case "refused":
        return fileApiError(outcome.code);
      case "incomplete":
        return fileApiError("UPLOAD_INCOMPLETE");
      case "closed":
        return fileApiError("UPLOAD_CLOSED");
      case "unavailable":
        return fileApiError("STORAGE_UNAVAILABLE");
    }
  }, "stream");
}
