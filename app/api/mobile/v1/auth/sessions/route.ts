import { readActiveSessions } from "@/lib/auth/session-select";
import {
  mobileDoor,
  mobileJson,
  parseMobileInput,
  requireId,
  requireMobileUser,
} from "@/lib/mobile/v1/door";
import { spend } from "@/lib/mobile/v1/limits";
import { sessionMgmtUserLimiter } from "@/lib/rate-limit";
import { SessionsResponse } from "@/schemas/mobile/v1/auth";
import { PageQuery } from "@/schemas/mobile/v1/common";

/** The person's signed-in devices, newest first. */
export const GET = mobileDoor("auth.sessions", async (req) => {
  const { user, session } = await requireMobileUser();
  await spend(sessionMgmtUserLimiter, `session-mgmt-user:${user.id}`);
  const query = req.nextUrl.searchParams;
  const cursor = query.get("cursor");
  const { limit } = parseMobileInput(PageQuery, {
    limit: query.get("limit") ?? undefined,
  });
  const page = await readActiveSessions(user.id, {
    limit,
    cursor: cursor ? requireId(cursor) : undefined,
    currentSessionId: session.id,
  });
  return mobileJson(SessionsResponse, {
    items: page.sessions.map((row) => ({
      id: row.id,
      label: row.label,
      createdAt: row.createdAt.toISOString(),
      expiresAt: row.expiresAt.toISOString(),
      isCurrent: row.isCurrent,
      ipAddress: row.ipAddress,
    })),
    nextCursor: page.nextCursor,
  });
});
