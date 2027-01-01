/** Ending all sessions also ends the sign-ins under way: docs/authentication/ending-sign-ins.md. */
import { randomBytes } from "node:crypto";
import {
  defineRequestState,
  runWithRequestState,
} from "@better-auth/core/context";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthMiddleware, isAPIError } from "better-auth/api";
import { deleteSessionCookie } from "better-auth/cookies";
import { z } from "zod";
import { scheduleAfter } from "@/lib/api/after-safe";
import {
  stampSessionEnds,
  type EndedSessions,
} from "@/lib/auth/session-access-log";
import {
  revokeAllUserSessions,
  revokeSessionById,
} from "@/lib/auth/session-revoke";
import { reportSentryError } from "@/lib/observability/report";
import prisma, { type Tx } from "@/lib/prisma";

/** What one request wrote that lets somebody in, now or later. */
interface Journal {
  sessions: { id: string; userId: string }[];
  /** Provider links, and a first password with the hash it was written with. */
  links: { id: string; userId: string; password: string | null }[];
  /** Hashes written over an existing password. */
  passwords: string[];
  /** Reset links, codes and two-factor steps; the user is null where the row does not name one. */
  tokens: { id: string; userId: string | null }[];
}
const emptyJournal = (): Journal => ({
  sessions: [],
  links: [],
  passwords: [],
  tokens: [],
});

interface AuthRequest {
  /** What had committed when the request began. */
  snapshot: string | null;
  /** The revocations the request itself made. */
  own: string[];
  /** It could not end the sessions it had to end, so nothing it wrote may stay. */
  failed: boolean;
  /** Written and not yet checked. */
  journal: Journal;
}
const current = defineRequestState<AuthRequest>(() => ({
  snapshot: null,
  own: [],
  failed: false,
  journal: emptyJournal(),
}));

/** Reads a session on every page and writes none, so it needs no start. */
const READ_ONLY_PATHS = new Set(["/get-session", "/ok", "/error"]);

/** First thing in every auth request, before it reads a credential. */
export async function noteSignInStart(path: string | undefined): Promise<void> {
  const request = await current.get();
  if (READ_ONLY_PATHS.has(path ?? "") || request.snapshot) return;
  const [{ snapshot }] = await prisma.$queryRaw<{ snapshot: string }[]>`
    SELECT pg_current_snapshot()::text AS snapshot`;
  request.snapshot = snapshot;
}

/** The database hooks write the journal: first thing after the row is written. */
export const noteWritten = {
  session: async (row: { id: string; userId: string }) => {
    const { journal } = await current.get();
    journal.sessions.push({ id: row.id, userId: row.userId });
  },
  link: async (row: {
    id: string;
    userId: string;
    password?: string | null;
  }) => {
    const { journal } = await current.get();
    const { id, userId, password = null } = row;
    journal.links.push({ id, userId, password });
  },
  /** Before the write: the library's hook after it does not always name the row. */
  password: async (hash: string) => {
    (await current.get()).journal.passwords.push(hash);
  },
  token: async (row: { id: string; value: string }) => {
    const { journal } = await current.get();
    const userId = z.uuid().safeParse(row.value).data ?? null;
    journal.tokens.push({ id: row.id, userId });
  },
};

/**
 * Whether the request began after these people's sessions were last ended. The lock is a statement
 * of its own: it waits for a revocation under way, and the next statement then sees its number as used.
 * A number this database has not used yet comes from the one it was restored from.
 */
async function stillValid(
  tx: Tx,
  { snapshot, own }: AuthRequest,
  userIds: string[],
): Promise<boolean> {
  if (!snapshot) return false;
  await tx.$queryRaw`
    SELECT 1 FROM "User" WHERE "id" = ANY(${userIds}::uuid[])
    ORDER BY "id" FOR SHARE`;
  const rows = await tx.$queryRaw<{ valid: boolean }[]>`
    SELECT CASE
      WHEN "signInsEndedByTx" IS NULL THEN true
      WHEN "signInsValidFrom" < clock_timestamp() - interval '1 hour' THEN true
      WHEN "signInsEndedByTx" = ANY(${own}::text[]) THEN true
      WHEN "signInsEndedByTx"::xid8 >= pg_snapshot_xmax(pg_current_snapshot()) THEN true
      ELSE pg_visible_in_snapshot("signInsEndedByTx"::xid8, ${snapshot}::pg_snapshot)
    END AS valid
    FROM "User" WHERE "id" = ANY(${userIds}::uuid[])`;
  return rows.length === userIds.length && rows.every((row) => row.valid);
}

/** Removes exactly what the journal lists. A password written since by another request stays. */
async function removeWritten(
  tx: Tx,
  { sessions, links, passwords, tokens }: Journal,
): Promise<EndedSessions[]> {
  const ended: EndedSessions[] = [];
  for (const { id, userId } of sessions) {
    ended.push(...(await revokeSessionById(tx, userId, id)).ended);
  }
  for (const { id, password } of links) {
    await tx.account.deleteMany({ where: { id, password } });
  }
  if (passwords.length > 0) {
    await tx.account.updateMany({
      where: { providerId: "credential", password: { in: passwords } },
      // Not a bcrypt hash, so no password matches it.
      data: { password: `!disabled:${randomBytes(32).toString("base64url")}` },
    });
  }
  await tx.verification.deleteMany({
    where: { id: { in: tokens.map(({ id }) => id) } },
  });
  return ended;
}

/** Whose sessions decide about the journal. */
async function peopleIn(tx: Tx, journal: Journal): Promise<string[]> {
  const changed =
    journal.passwords.length === 0
      ? []
      : await tx.account.findMany({
          where: {
            providerId: "credential",
            password: { in: journal.passwords },
          },
          select: { userId: true },
        });
  return [
    ...new Set(
      [
        ...journal.sessions,
        ...journal.links,
        ...journal.tokens,
        ...changed,
      ].flatMap(({ userId }) => userId ?? []),
    ),
  ];
}

/** Checks everything written since the last call and removes it when it came too late; false then. */
async function settle(request: AuthRequest): Promise<boolean> {
  const { journal } = request;
  if (Object.values(journal).every((rows) => rows.length === 0)) return true;
  let valid = !request.failed;
  if (valid) {
    try {
      valid = await prisma.$transaction(async (tx) => {
        const people = await peopleIn(tx, journal);
        return people.length === 0 || stillValid(tx, request, people);
      });
    } catch (error) {
      reportSentryError(error, { subsystem: "auth", op: "sign-in-gate" });
      valid = false;
    }
  }
  if (!valid) {
    const ended = await prisma.$transaction((tx) => removeWritten(tx, journal));
    await stampSessionEnds(ended);
  }
  request.journal = emptyJournal();
  return valid;
}

const SIGN_IN_ENDED = {
  code: "SIGN_IN_ENDED",
  message: "Please sign in again.",
};

/** Answers that don't tell whether the address has an account, and must not take longer when it has one. */
const SETTLED_LATER = new Set(["/sign-up/email", "/request-password-reset"]);

/**
 * The gate every auth request passes after all other work and before its answer leaves. Nothing that
 * writes may run after it, so it is the last plugin but for the one that copies the cookies.
 */
export const signInGate = {
  id: "sign-in-gate",
  hooks: {
    after: [
      {
        matcher: () => true,
        handler: createAuthMiddleware(async (ctx) => {
          const request = await current.get();
          if (SETTLED_LATER.has(ctx.path ?? "")) {
            const later = { ...request };
            request.journal = emptyJournal();
            void scheduleAfter(() => settle(later), "auth:sign-in-gate");
            return;
          }
          if (await settle(request)) return;
          ctx.context.setNewSession(null);
          deleteSessionCookie(ctx);
          const { returned } = ctx.context;
          if (isAPIError(returned) && returned.statusCode >= 400) return;
          // A provider's callback is a page load, so the person lands on the sign-in page.
          if (ctx.path?.includes("/callback/")) {
            throw ctx.redirect(`/auth/signin?error=${SIGN_IN_ENDED.code}`);
          }
          throw new APIError("UNAUTHORIZED", SIGN_IN_ENDED);
        }),
      },
    ],
  },
} satisfies BetterAuthPlugin;

/**
 * Runs one call of the library so that the gate also closes after an unexpected error, which skips
 * the library's own hooks.
 */
export async function throughSignInGate(
  call: () => Promise<Response>,
): Promise<Response> {
  return runWithRequestState(new WeakMap(), async () => {
    let valid = true;
    let response: Response;
    try {
      response = await call();
    } finally {
      valid = await settle(await current.get());
    }
    return valid || response.status >= 400
      ? response
      : Response.json(SIGN_IN_ENDED, { status: 401 });
  });
}

/**
 * Ends all sessions from inside a request that goes on, and lets what this request writes pass the
 * gate. Refuses when somebody else has ended them since it began.
 */
export async function endSessionsWithinRequest(userId: string): Promise<void> {
  const request = await current.get();
  const own = await prisma
    .$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${userId} FOR UPDATE`;
      if (!(await stillValid(tx, request, [userId]))) return null;
      const { ended } = await revokeAllUserSessions(tx, userId);
      const [{ id }] = await tx.$queryRaw<{ id: string }[]>`
        SELECT pg_current_xact_id()::text AS id`;
      return { id, ended };
    })
    .catch((error: unknown) => {
      request.failed = true;
      throw error;
    });
  if (!own) throw new APIError("UNAUTHORIZED", SIGN_IN_ENDED);
  request.own.push(own.id);
  await stampSessionEnds(own.ended);
}
