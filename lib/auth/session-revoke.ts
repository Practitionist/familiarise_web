import type { Prisma, SessionEndReason } from "@prisma/client";
import { type PrismaLike } from "@/lib/prisma";
import { singleUseTokensOf } from "@/lib/auth/verification-rows";
import { endSessions, type EndedSessions } from "@/lib/auth/session-access-log";

/**
 * The single choke point for ending auth sessions.
 *
 * Three callers, one function each — ban/suspend (`lib/moderation/
 * side-effects.ts`), staff support (`app/api/admin/users/...`), and the
 * user-facing device routes (`app/api/user/sessions/...`) all end
 * sessions here instead of inlining `session.deleteMany`. That keeps the
 * ownership predicate and the idempotency shape in one reviewed place.
 *
 * Why Prisma and not BetterAuth's admin plugin (`auth.api.
 * revokeUserSessions`), even though the plugin IS installed: the plugin
 * endpoint is caller-scoped — it runs `adminMiddleware` + a
 * `session:["revoke"]` permission check against the CALLING admin's
 * session. A system-initiated revoke (moderation tx, erasure)
 * has no caller session and runs inside a transaction the plugin cannot
 * join, so direct deletes are the correct primitive. Each returns the ended
 * sessions; the caller passes them to `stampSessionEnds` once its write commits.
 */

export interface RevokeResult {
  /** Sessions rows actually removed. */
  revoked: number;
  /** For the CERT-In access log, stamped after commit. */
  ended: EndedSessions[];
}

async function end(
  db: PrismaLike,
  where: Prisma.SessionWhereInput,
  reason: SessionEndReason = "REVOKED",
): Promise<RevokeResult> {
  const { count, ended } = await endSessions(db, where, reason);
  return { revoked: count, ended: [ended] };
}

/**
 * Ends the sign-ins under way for a user, pending codes and two-factor steps included:
 * the gate (lib/auth/sign-in-gate.ts) removes what they write. Always before the delete, so a
 * session written in between is either deleted or refused.
 */
async function endSignIns(db: PrismaLike, userId: string): Promise<void> {
  const [user] = await db.$queryRaw<{ email: string }[]>`
    UPDATE "User"
    SET "signInsValidFrom" = clock_timestamp(),
        "signInsEndedByTx" = pg_current_xact_id()::text
    WHERE "id" = ${userId}
    RETURNING "email"`;
  if (!user) return;
  await db.verification.deleteMany({
    where: singleUseTokensOf({ id: userId, email: user.email }),
  });
}

/**
 * End every session for a user. System-initiated (ban, erasure, staff
 * escalation): no caller session required, transaction-safe — pass the
 * ambient `tx` and the deletes join it atomically with the ban flags.
 */
export async function revokeAllUserSessions(
  db: PrismaLike,
  userId: string,
): Promise<RevokeResult> {
  await endSignIns(db, userId);
  return end(db, { userId });
}

/**
 * End the session a browser's cookie carried when that browser has just been
 * issued a different one, so the overwritten row does not linger as a device.
 */
export async function revokeSessionByToken(
  db: PrismaLike,
  token: string,
): Promise<RevokeResult> {
  return end(db, { token });
}

/**
 * End every session for a user except one. Powers "log out everywhere
 * else": the current session survives so the user is not signed out of
 * the device they are holding.
 */
export async function revokeUserSessionsExcept(
  db: PrismaLike,
  userId: string,
  keepSessionId: string,
): Promise<RevokeResult> {
  await endSignIns(db, userId);
  return end(db, { userId, id: { not: keepSessionId } });
}

/**
 * End one session by its row id. The `userId` in the `where` clause IS
 * the ownership proof: a foreign id matches zero rows and revokes
 * nothing, so callers never need a separate read-then-check. Uses
 * `deleteMany` (not `delete`) so a concurrent second revoke of the
 * same row is a 0-count success, not a P2025 throw — revocation is
 * idempotent by construction. `reason` is EXPIRED when the lifetime policy ends it.
 */
export async function revokeSessionById(
  db: PrismaLike,
  userId: string,
  sessionId: string,
  reason: SessionEndReason = "REVOKED",
): Promise<RevokeResult> {
  return end(db, { id: sessionId, userId }, reason);
}

/**
 * End every session of every user whose email is on `domain`, members of an
 * org or not, except `keepSessionId`. Used when SSO enforcement starts to bite
 * on a domain.
 */
export async function revokeEmailDomainSessions(
  db: PrismaLike,
  domain: string,
  keepSessionId?: string,
): Promise<RevokeResult> {
  const people = await db.$queryRaw<{ id: string; email: string }[]>`
    UPDATE "User"
    SET "signInsValidFrom" = clock_timestamp(),
        "signInsEndedByTx" = pg_current_xact_id()::text
    WHERE lower(split_part("email", '@', 2)) = ${domain.toLowerCase()}
    RETURNING "id", "email"`;
  // Three bind values a person, and Postgres takes 32,767 in one statement.
  for (let from = 0; from < people.length; from += 1_000) {
    await db.verification.deleteMany({
      where: singleUseTokensOf(...people.slice(from, from + 1_000)),
    });
  }
  return end(db, {
    user: { email: { endsWith: `@${domain}`, mode: "insensitive" } },
    ...(keepSessionId ? { id: { not: keepSessionId } } : {}),
  });
}
