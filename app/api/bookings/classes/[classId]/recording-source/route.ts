import {
  handleGetRecordingSource,
  handlePatchRecordingSource,
} from "@/lib/stream/recording-sharing";

/** The batch's pinned recording source: the plan owner's picker data and its set or clear. */
type RouteContext = { params: Promise<{ classId: string }> };

export async function GET(_request: Request, { params }: RouteContext) {
  const { classId } = await params;
  return handleGetRecordingSource("class", classId);
}

export async function PATCH(request: Request, { params }: RouteContext) {
  const { classId } = await params;
  return handlePatchRecordingSource(request, "class", classId);
}
