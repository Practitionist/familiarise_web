import { NextResponse } from "next/server";

import { reportSentryError } from "@/lib/observability/report";
import { removeIntroVideo } from "@/lib/profiles/intro-video";
import {
  introVideoCaller,
  introVideoError,
} from "@/lib/profiles/intro-video-route";

/** DELETE: removes the caller's uploaded intro video and clears its columns. */
export async function DELETE() {
  try {
    const caller = await introVideoCaller();
    if (!caller.ok) return caller.response;
    const removed = await removeIntroVideo(caller.owner);
    if (!removed.ok) return introVideoError(removed);
    return NextResponse.json(
      { removed: removed.removed },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (error) {
    reportSentryError(error, {
      subsystem: "storage",
      op: "intro-video.delete",
    });
    return introVideoError({ code: "SERVER_ERROR" });
  }
}
