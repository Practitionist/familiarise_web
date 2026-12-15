import {
  handleGetRecordingSource,
  handlePatchRecordingSource,
} from "@/lib/stream/recording-sharing";

/** The run's pinned recording source: the plan owner's picker data and its set or clear. */
type RouteContext = { params: Promise<{ webinarId: string }> };

export async function GET(_request: Request, { params }: RouteContext) {
  const { webinarId } = await params;
  return handleGetRecordingSource("webinar", webinarId);
}

export async function PATCH(request: Request, { params }: RouteContext) {
  const { webinarId } = await params;
  return handlePatchRecordingSource(request, "webinar", webinarId);
}
