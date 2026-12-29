import type { Prisma } from "@prisma/client";
import { deriveDeviceLabel } from "@/lib/auth/device-label";
import prisma from "@/lib/prisma";

/**
 * The session visibility boundary; see docs/authentication/architecture.md.
 *
 * A session TOKEN is a bearer credential for the whole account.
 * BetterAuth's `listSessions()` (1.7.14) returns the raw token
 * for every device, so the browser must never call it — every session
 * list in this app reads through THIS select instead. `token` is absent
 * by construction, and `userAgent` is read only to derive the display
 * label: the raw string never leaves the server (it is a fingerprint).
 *
 * `__tests__/security/session-payload-allowlist.test.ts` pins both the
 * select keys and the mapper output keys — adding `token` (or any new
 * column) to either fails the suite, the same tripwire ADR 20 sets for
 * org content fields.
 */
export const SESSION_PUBLIC_SELECT = {
  id: true,
  createdAt: true,
  updatedAt: true,
  expiresAt: true,
  ipAddress: true,
  userAgent: true,
} as const;

export type SessionPublicRow = Prisma.SessionGetPayload<{
  select: typeof SESSION_PUBLIC_SELECT;
}>;

export interface PublicSession {
  id: string;
  /** Human label derived from `userAgent` ("Chrome on macOS"). */
  label: string;
  ipAddress: string | null;
  createdAt: Date;
  /**
   * Last time BetterAuth refreshed this session (`updatedAt`): daily for a
   * consumer, every read for a capped (operator or SSO) session.
   */
  lastSeenAt: Date;
  expiresAt: Date;
  /** True when this row is the caller's own session. */
  isCurrent: boolean;
}

export function toPublicSession(
  row: SessionPublicRow,
  currentSessionId?: string,
): PublicSession {
  return {
    id: row.id,
    label: deriveDeviceLabel(row.userAgent),
    ipAddress: row.ipAddress,
    createdAt: row.createdAt,
    lastSeenAt: row.updatedAt,
    expiresAt: row.expiresAt,
    isCurrent: currentSessionId !== undefined && row.id === currentSessionId,
  };
}

const activeSessionsOf = (userId: string) => ({
  userId,
  expiresAt: { gt: new Date() },
});

export const countActiveSessions = (userId: string) =>
  prisma.session.count({ where: activeSessionsOf(userId) });

/** One page of a user's unexpired sessions, newest first; `cursor` is the last id of the page before. */
export async function readActiveSessions(
  userId: string,
  page: { limit: number; cursor?: string; currentSessionId: string },
): Promise<{ sessions: PublicSession[]; nextCursor: string | null }> {
  const rows = await prisma.session.findMany({
    where: activeSessionsOf(userId),
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: page.limit + 1,
    ...(page.cursor ? { cursor: { id: page.cursor }, skip: 1 } : {}),
    select: SESSION_PUBLIC_SELECT,
  });
  const shown = rows.slice(0, page.limit);
  return {
    sessions: shown.map((row) => toPublicSession(row, page.currentSessionId)),
    nextCursor: rows.length > page.limit ? shown[shown.length - 1].id : null,
  };
}
