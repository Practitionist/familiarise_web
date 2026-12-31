import { Prisma, type SessionEndReason } from "@prisma/client";
import { z } from "zod";
import { withdrawUnusedRequestTx } from "@/lib/compliance/erasure/keep-account";
import prisma, { type PrismaLike } from "@/lib/prisma";
import { reportSentryError } from "@/lib/observability/report";
import { CLIENT_IP_HEADER } from "@/lib/request-ip";

/** The Session columns the CERT-In access log copies. */
export const SESSION_SNAPSHOT = {
  id: true,
  userId: true,
  ipAddress: true,
  userAgent: true,
  createdAt: true,
  expiresAt: true,
} as const satisfies Prisma.SessionSelect;

export type SessionSnapshot = Prisma.SessionGetPayload<{
  select: typeof SESSION_SNAPSHOT;
}>;

type HookSession = {
  id: string;
  userId: string;
  createdAt: Date;
  expiresAt: Date;
  ipAddress?: string | null;
  userAgent?: string | null;
};

/** The snapshot of a row Better Auth hands its database hooks. */
export function sessionSnapshot(session: HookSession): SessionSnapshot {
  return {
    id: session.id,
    userId: session.userId,
    ipAddress: session.ipAddress ?? null,
    userAgent: session.userAgent ?? null,
    createdAt: new Date(session.createdAt),
    expiresAt: new Date(session.expiresAt),
  };
}

let tableReady = false;
let reported = false;

/**
 * True once `SessionAccessLog` exists. The probe cannot fail on a missing
 * table, so it is safe inside a caller's transaction; a positive answer is cached.
 */
export async function sessionAccessLogReady(db: PrismaLike): Promise<boolean> {
  if (tableReady) return true;
  try {
    const [row] = await db.$queryRaw<{ ready: boolean }[]>`
      SELECT to_regclass('"SessionAccessLog"') IS NOT NULL AS ready`;
    tableReady = row?.ready === true;
  } catch {
    return false;
  }
  return tableReady;
}

/** Access logging never fails the auth action it records; Sentry hears once per process. */
async function guarded(op: string, write: () => Promise<unknown>) {
  try {
    await write();
    return true;
  } catch (error) {
    console.error(`[session-access-log] ${op} failed`, error);
    if (!reported) {
      reported = true;
      reportSentryError(error, {
        subsystem: "auth",
        op: `sessionAccessLog.${op}`,
      });
    }
    return false;
  }
}

/** Better Auth's endpoint path decides why a hook-deleted row ended. */
export function endReasonForPath(path: string | undefined): SessionEndReason {
  if (!path) return "UNKNOWN";
  if (path === "/sign-out") return "SIGN_OUT";
  if (path === "/get-session") return "EXPIRED_COOKIE";
  return "REVOKED";
}

const clientIp = z
  .string()
  .trim()
  .pipe(z.union([z.ipv4(), z.ipv6()]));

/**
 * One row per new session, written by the `session.create.after` hook. CERT-In
 * needs the source IP, so the full stamped address wins over `Session.ipAddress`,
 * which Better Auth masks to the /64 for IPv6. Resolves whether the account was
 * live as the row was written, or null when the log could not tell.
 */
export async function recordSessionStart(
  session: SessionSnapshot,
  headers?: { get(name: string): string | null } | null,
): Promise<boolean | null> {
  if (!(await sessionAccessLogReady(prisma))) return null;
  const stamped = clientIp.safeParse(headers?.get(CLIENT_IP_HEADER));
  let live: boolean | null = null;
  await guarded("start", async () => {
    const [row] = await prisma.$queryRaw<{ userId: string | null }[]>`
      INSERT INTO "SessionAccessLog"
        ("id", "sessionId", "userId", "ipAddress", "userAgent", "startedAt")
      VALUES (uuidv7(), ${session.id}, ${liveUserId(session.userId, true)},
        ${stamped.success ? stamped.data : session.ipAddress},
        ${session.userAgent}, ${session.createdAt})
      ON CONFLICT ("sessionId") DO NOTHING
      RETURNING "userId"`;
    if (row) live = row.userId !== null;
  });
  return live;
}

/**
 * Keeps when the account was last signed in to, and ends a clean-up of it as an unused account, which
 * would block its bookings. A failure is reported and never stops the sign-in.
 */
export async function recordSignIn(userId: string): Promise<void> {
  try {
    await prisma.$transaction(async (tx) => {
      const [user] = await tx.user.updateManyAndReturn({
        where: { id: userId, erasedAt: null },
        data: { lastSignInAt: new Date() },
        select: { onboardingCompleted: true },
      });
      if (user && !user.onboardingCompleted) {
        await withdrawUnusedRequestTx(tx, userId);
      }
    });
  } catch (error) {
    reportSentryError(error, {
      subsystem: "auth",
      op: "record-sign-in",
      level: "warning",
    });
  }
}

/** A session row as the log stores it; erasure stamps without the user link. */
type LoggedSession = Omit<SessionSnapshot, "userId"> & {
  userId: string | null;
};

/** Rows per end-stamp INSERT: 8 binds each, well under Postgres's 65,535. */
const END_STAMP_CHUNK = 1000;

/**
 * The link a created row carries: NULL once the account is erased or gone. The
 * share lock orders the stamp against a concurrent erasure, which detaches only
 * after it has locked the user row.
 */
function liveUserId(userId: string | null, lockUser: boolean) {
  if (userId === null) return Prisma.sql`NULL`;
  return Prisma.sql`(SELECT u."id" FROM "User" u
    WHERE u."id" = ${userId} AND u."erasedAt" IS NULL
    ${lockUser ? Prisma.sql`FOR SHARE` : Prisma.empty})`;
}

/**
 * Stamps the end of each session, creating the row if its start was never
 * logged. A row already past `expiresAt` ended then, as EXPIRED unless Better
 * Auth removed it on cookie presentation. The first stamp wins. Returns false
 * when any chunk failed. `sessionsLocked`: the caller's transaction holds these
 * sessions' row locks, which already orders it against erasure, so the user row
 * is read without a lock that would invert erasure's lock order.
 */
export async function recordSessionEnds(
  db: PrismaLike,
  sessions: readonly LoggedSession[],
  reason: SessionEndReason,
  now: Date = new Date(),
  { sessionsLocked = false }: { sessionsLocked?: boolean } = {},
): Promise<boolean> {
  if (sessions.length === 0) return true;
  if (!(await sessionAccessLogReady(db))) return false;
  let ok = true;
  for (let i = 0; i < sessions.length; i += END_STAMP_CHUNK) {
    const rows = sessions.slice(i, i + END_STAMP_CHUNK).map((s) => {
      const expired = s.expiresAt <= now;
      const endReason: SessionEndReason =
        expired && reason !== "EXPIRED_COOKIE" ? "EXPIRED" : reason;
      return Prisma.sql`(uuidv7(), ${s.id},
        ${liveUserId(s.userId, !sessionsLocked)}, ${s.ipAddress},
        ${s.userAgent}, ${s.createdAt}, ${expired ? s.expiresAt : now},
        ${endReason}::"SessionEndReason")`;
    });
    const written = await guarded(
      "end",
      () =>
        db.$executeRaw`
        INSERT INTO "SessionAccessLog"
          ("id", "sessionId", "userId", "ipAddress", "userAgent", "startedAt", "endedAt", "endReason")
        VALUES ${Prisma.join(rows)}
        ON CONFLICT ("sessionId") DO UPDATE
          SET "endedAt" = EXCLUDED."endedAt", "endReason" = EXCLUDED."endReason"
          WHERE "SessionAccessLog"."endedAt" IS NULL`,
    );
    ok &&= written;
  }
  return ok;
}

/** Sessions a write deleted, waiting for `stampSessionEnds` once it is durable. */
export interface EndedSessions {
  sessions: SessionSnapshot[];
  reason: SessionEndReason;
  endedAt: Date;
}

/**
 * Deletes the sessions matching `where` and returns them for the access log
 * without touching it, so a transaction caller stamps only after it commits.
 * The delete keeps the caller's predicate, so a row created after the read is still revoked.
 */
export async function endSessions(
  db: PrismaLike,
  where: Prisma.SessionWhereInput,
  reason: SessionEndReason,
): Promise<{ count: number; ended: EndedSessions }> {
  const endedAt = new Date();
  const sessions = (await sessionAccessLogReady(db))
    ? await db.session.findMany({ where, select: SESSION_SNAPSHOT })
    : [];
  const { count } = await db.session.deleteMany({ where });
  return { count, ended: { sessions, reason, endedAt } };
}

/**
 * Stamps ended sessions on the global client, after the deleting write has
 * committed; never throws. `forgetUser` drops the link for an erased account.
 * Returns how many went unstamped; the prune ages those rows from their start.
 */
export async function stampSessionEnds(
  ended: readonly EndedSessions[],
  { forgetUser = false }: { forgetUser?: boolean } = {},
): Promise<number> {
  let unstamped = 0;
  for (const batch of ended) {
    const sessions = forgetUser
      ? batch.sessions.map((s) => ({ ...s, userId: null }))
      : batch.sessions;
    if (
      !(await recordSessionEnds(prisma, sessions, batch.reason, batch.endedAt))
    ) {
      unstamped += sessions.length;
    }
  }
  return unstamped;
}

/**
 * Erasure keeps the IP, user agent and times until the 180-day prune (a legal
 * obligation under DPDP s.17 and the CERT-In Directions) and drops the user link.
 */
export async function detachSessionAccessLogs(db: PrismaLike, userId: string) {
  if (!(await sessionAccessLogReady(db))) return;
  await db.sessionAccessLog.updateMany({
    where: { userId },
    data: { userId: null },
  });
}

const EXPORT_ROWS = 500;

/** The user's newest access-log rows for the DPDP export, and whether older ones were left out. */
export async function readSessionAccessLog(userId: string) {
  if (!(await sessionAccessLogReady(prisma))) {
    return { rows: [], truncated: false };
  }
  const rows = await prisma.sessionAccessLog.findMany({
    where: { userId },
    orderBy: { startedAt: "desc" },
    take: EXPORT_ROWS + 1,
    select: {
      startedAt: true,
      endedAt: true,
      endReason: true,
      ipAddress: true,
      userAgent: true,
    },
  });
  return {
    rows: rows.slice(0, EXPORT_ROWS),
    truncated: rows.length > EXPORT_ROWS,
  };
}
