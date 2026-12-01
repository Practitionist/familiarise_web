import { NextResponse } from "next/server";

import { getSession } from "@/lib/auth-server";
import { answerFileRoute, fileApiError } from "@/lib/documents/api-error";
import { loadRecordingView } from "@/lib/stream/recording-slots";
import { reportSentryError } from "@/lib/observability/report";
import { loadUploadSlots } from "@/lib/stream/recording-upload";

/** The booking's recordings as the viewer's session slots, with parts and catch-up; a host also gets each ended session's upload facts. */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ appointmentId: string }> },
) {
  return answerFileRoute(async () => {
    const session = await getSession();
    if (!session?.user?.id) return fileApiError("UNAUTHORIZED");
    const { appointmentId } = await params;
    const view = await loadRecordingView(appointmentId, session.user.id);
    if (!view) return fileApiError("NOT_FOUND");
    // The recordings answer without upload controls when the upload facts cannot be read.
    const uploads =
      view.viewerRole === "host"
        ? await loadUploadSlots(
            appointmentId,
            session.user.id,
            new Date(),
          ).catch((error: unknown) => {
            reportSentryError(error, {
              subsystem: "stream",
              op: "recordings.loadUploadSlots",
              extra: { appointmentId },
            });
            return undefined;
          })
        : undefined;
    return NextResponse.json(uploads ? { ...view, uploads } : view, {
      headers: { "Cache-Control": "private, no-store" },
    });
  }, "stream");
}
