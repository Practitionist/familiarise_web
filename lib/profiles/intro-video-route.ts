import "server-only";

import type { Ratelimit } from "@upstash/ratelimit";
import { NextResponse } from "next/server";

import prisma from "@/lib/prisma";
import { getSession } from "@/lib/auth-server";
import {
  SessionLookupFailedError,
  sessionLookupFailedResponse,
} from "@/lib/auth/session-lookup-error";
import { applyRateLimit } from "@/lib/rate-limit";
import {
  INTRO_VIDEO_ERROR_STATUS,
  introVideoErrorMessage,
  type IntroVideoError,
} from "./intro-video-contract";
import type { IntroVideoOwner } from "./intro-video";

/** The one refusal body the intro video routes answer with: `{ code, error, reason?, codec? }`. */
export function introVideoError(
  refusal: Pick<IntroVideoError, "code" | "reason" | "codec">,
): NextResponse<IntroVideoError> {
  return NextResponse.json(
    { ...refusal, error: introVideoErrorMessage(refusal) },
    {
      status: INTRO_VIDEO_ERROR_STATUS[refusal.code],
      headers: { "Cache-Control": "private, no-store" },
    },
  );
}

/** The signed-in caller's own consultant profile, rate limited when a limiter is given; a failed session lookup is a 503. */
export async function introVideoCaller(
  limiter?: Ratelimit,
): Promise<
  { ok: true; owner: IntroVideoOwner } | { ok: false; response: Response }
> {
  let session: Awaited<ReturnType<typeof getSession>>;
  try {
    session = await getSession();
  } catch (error) {
    if (!(error instanceof SessionLookupFailedError)) throw error;
    return { ok: false, response: sessionLookupFailedResponse() };
  }
  if (!session?.user?.id) {
    return { ok: false, response: introVideoError({ code: "UNAUTHORIZED" }) };
  }
  const userId = session.user.id;
  if (limiter) {
    const limited = await applyRateLimit(limiter, `intro-video:${userId}`);
    if (limited) return { ok: false, response: limited };
  }
  const profile = await prisma.consultantProfile.findFirst({
    where: { userId, deletedAt: null },
    select: { id: true },
  });
  if (!profile) {
    return { ok: false, response: introVideoError({ code: "NOT_FOUND" }) };
  }
  return { ok: true, owner: { consultantProfileId: profile.id, userId } };
}
