import { NextResponse } from "next/server";

import { documentCommitLimiter } from "@/lib/rate-limit";
import { reportSentryError } from "@/lib/observability/report";
import { commitIntroVideo } from "@/lib/profiles/intro-video";
import { IntroVideoCommitRequestSchema } from "@/lib/profiles/intro-video-contract";
import {
  introVideoCaller,
  introVideoError,
} from "@/lib/profiles/intro-video-route";

/** POST: probes the uploaded MP4 and makes it the caller's intro video. */
export async function POST(request: Request) {
  try {
    const caller = await introVideoCaller(documentCommitLimiter);
    if (!caller.ok) return caller.response;
    const raw: unknown = await request.json().catch(() => undefined);
    const parsed = IntroVideoCommitRequestSchema.safeParse(raw);
    if (!parsed.success) return introVideoError({ code: "INVALID_INPUT" });

    const committed = await commitIntroVideo(caller.owner, parsed.data.path);
    if (!committed.ok) return introVideoError(committed);
    return NextResponse.json(
      { url: committed.url, durationSeconds: committed.durationSeconds },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (error) {
    reportSentryError(error, {
      subsystem: "storage",
      op: "intro-video.commit",
    });
    return introVideoError({ code: "SERVER_ERROR" });
  }
}
