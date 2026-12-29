import { NextResponse, type NextRequest } from "next/server";
import { requireApiAuth } from "@/lib/auth-helpers";
import { applyRateLimit, sessionMgmtUserLimiter } from "@/lib/rate-limit";
import { sessionRouteError } from "@/lib/auth/session-response";
import {
  countActiveSessions,
  readActiveSessions,
} from "@/lib/auth/session-select";

/**
 * GET /api/user/sessions — the caller's active sessions for the
 * "where you're signed in" list, newest first, one page at a time.
 *
 * Reads through SESSION_PUBLIC_SELECT, never through BetterAuth's
 * `listSessions` (which returns the raw session token per device).
 * `?cursor=<session id>` continues after that row; `total` counts every
 * active session so the list can say how many remain.
 */
const PAGE_SIZE = 25;

export async function GET(req: NextRequest) {
  try {
    const auth = await requireApiAuth();
    if (auth.error) return auth.error;

    // Per-user bucket (the precise gate; the edge IP rule is coarse
    // friction for NAT-shared offices).
    const limited = await applyRateLimit(
      sessionMgmtUserLimiter,
      `session-mgmt-user:${auth.session.user.id}`,
    );
    if (limited) return limited;

    const cursor = req.nextUrl.searchParams.get("cursor") || undefined;
    const userId = auth.session.user.id;
    const [page, total] = await Promise.all([
      readActiveSessions(userId, {
        limit: PAGE_SIZE,
        cursor,
        currentSessionId: auth.session.session.id,
      }),
      countActiveSessions(userId),
    ]);
    return NextResponse.json({ ...page, total }, { status: 200 });
  } catch (error) {
    return sessionRouteError(
      "We couldn't load your sessions. Please try again.",
      error,
    );
  }
}
