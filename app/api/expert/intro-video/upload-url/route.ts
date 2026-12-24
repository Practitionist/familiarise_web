import { NextResponse } from "next/server";

import { documentUploadUrlLimiter } from "@/lib/rate-limit";
import { reportSentryError } from "@/lib/observability/report";
import { createIntroVideoUpload } from "@/lib/profiles/intro-video";
import { IntroVideoUploadUrlRequestSchema } from "@/lib/profiles/intro-video-contract";
import {
  introVideoCaller,
  introVideoError,
} from "@/lib/profiles/intro-video-route";

/** POST: a signed upload URL for one MP4 in the caller's own intro folder. */
export async function POST(request: Request) {
  try {
    const caller = await introVideoCaller(documentUploadUrlLimiter);
    if (!caller.ok) return caller.response;
    const raw: unknown = await request.json().catch(() => undefined);
    const parsed = IntroVideoUploadUrlRequestSchema.safeParse(raw);
    if (!parsed.success) return introVideoError({ code: "INVALID_INPUT" });

    const minted = await createIntroVideoUpload(caller.owner, parsed.data);
    if (!minted.ok) return introVideoError(minted);
    return NextResponse.json(
      { path: minted.path, signedUrl: minted.signedUrl, token: minted.token },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (error) {
    reportSentryError(error, {
      subsystem: "storage",
      op: "intro-video.upload-url",
    });
    return introVideoError({ code: "SERVER_ERROR" });
  }
}
