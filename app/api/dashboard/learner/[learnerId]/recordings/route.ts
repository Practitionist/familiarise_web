import { NextResponse } from "next/server";

import { readRecordingLibrary } from "@/lib/data/recording-library";
import { timedLibraryRead } from "@/lib/library/timed-read";
import { answerFileRoute } from "@/lib/documents/api-error";
import { personalLibraryRequest } from "@/lib/library/personal-library-route";

/** The personal recordings library: one page of bookings with their rows, filters in the query. */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ learnerId: string }> },
) {
  return answerFileRoute(async () => {
    const { learnerId } = await params;
    const library = await personalLibraryRequest(request, "learner", learnerId);
    if (!library.ok) return library.response;
    const page = await timedLibraryRead("recordings:learner", () =>
      readRecordingLibrary({
        userId: library.userId,
        owner: { kind: "personal", side: "learner" },
        query: library.query,
      }),
    );
    return NextResponse.json(page, {
      headers: { "Cache-Control": "private, no-store" },
    });
  }, "dashboard");
}
