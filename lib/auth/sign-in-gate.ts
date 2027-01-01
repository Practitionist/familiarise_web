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
import { emailOtpVerificationIdentifiers } from "@/lib/auth/verification-rows";
import { reportSentryError } from "@/lib/observability/report";
import prisma, { type Tx } from "@/lib/prisma";

/** What one request wrote that lets somebody in, now or later. */
interface Journal {
  sessions: { id: string; userId: string }[];
  /** Provider links, and a first password with the hash it was written with. */
  links: { id: string; userId: string; password: string | null }[];
  /** Written over an existing password, as stored until the gate accepts them. */
  passwords: string[];
  /** Reset links, codes and two-factor steps, with the person they name or the address a code is for. */
  tokens: { id: string; userId: string | null; email: string | null }[];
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
  /** Checked after the answer: see `SETTLED_LATER`. */
  later: boolean;
  /** Something it wrote came too late and was removed. */
  refused: boolean;
  /** One check at a time, so whoever asks second waits for the first one's verdict. */
  checking: Promise<unknown>;
}
const current = defineRequestState<AuthRequest>(() => ({
  snapshot: null,
  own: [],
  failed: false,
  journal: emptyJournal(),
  later: false,
  refused: false,
  checking: Promise.resolve(),
}));

/** No password matches a stored value that is not a bcrypt hash. */
const PENDING = "!pending:";

const withEmail = z.object({
  body: z.object({ email: z.string().trim().toLowerCase() }),
});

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

/** The database hooks write the journal: first thing after the row is written, for a password just before. */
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
  /** Returns what to store: the gate puts the hash itself in place. */
  password: async (hash: string) => {
    const stored = pendingPassword(hash);
    (await current.get()).journal.passwords.push(stored);
    return stored;
  },
  /** A code's row names nobody, so its person is found by the address in the request. */
  token: async (
    row: { id: string; value: string; identifier: string },
    ctx: unknown,
  ) => {
    const { journal } = await current.get();
    const userId = z.uuid().safeParse(row.value).data ?? null;
    const given = withEmail.safeParse(ctx).data?.body.email ?? null;
    const isCode =
      given && emailOtpVerificationIdentifiers(given).includes(row.identifier);
    journal.tokens.push({ id: row.id, userId, email: isCode ? given : null });
  },
};

/** A new password is stored so that it can't be used before the gate has accepted it. */
export const pendingPassword = (hash: string) => `${PENDING}${hash}`;

const lockPeople = (tx: Tx, userIds: string[]) => tx.$queryRaw`
  SELECT 1 FROM "User" WHERE "id" = ANY(${userIds}::uuid[])
  ORDER BY "id" FOR SHARE`;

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
  await lockPeople(tx, userIds);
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

/** Puts the accepted passwords in place. One that another request has replaced since stays replaced. */
async function activatePasswords(
  tx: Tx,
  { links, passwords }: Journal,
): Promise<void> {
  const written = [...passwords, ...links.flatMap((l) => l.password ?? [])];
  for (const stored of written.filter((p) => p.startsWith(PENDING))) {
    await tx.account.updateMany({
      where: { providerId: "credential", password: stored },
      data: { password: stored.slice(PENDING.length) },
    });
  }
}

/**
 * Removes exactly what the journal lists. A password written since by another request stays. The
 * User row is locked first, as by everything else that ends sessions or removes sign-in methods.
 */
async function removeWritten(
  tx: Tx,
  journal: Journal,
): Promise<EndedSessions[]> {
  await lockPeople(tx, await peopleIn(tx, journal));
  const { sessions, links, passwords, tokens } = journal;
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
  const { passwords } = journal;
  const changed =
    passwords.length === 0
      ? []
      : await tx.account.findMany({
          where: { providerId: "credential", password: { in: passwords } },
          select: { userId: true },
        });
  const emails = journal.tokens.flatMap(({ email }) => email ?? []);
  const addressed =
    emails.length === 0
      ? []
      : await tx.user.findMany({
          where: { email: { in: emails } },
          select: { id: true },
        });
  return [
    ...new Set(
      [
        ...journal.sessions,
        ...journal.links,
        ...journal.tokens,
        ...changed,
        ...addressed.map(({ id }) => ({ userId: id })),
      ].flatMap(({ userId }) => userId ?? []),
    ),
  ];
}

/** Checks everything written since the last call, and removes it when it came too late; false then. */
function settle(request: AuthRequest): Promise<boolean> {
  const verdict = request.checking
    .catch(() => undefined)
    .then(() => settleNow(request));
  request.checking = verdict;
  return verdict;
}

async function settleNow(request: AuthRequest): Promise<boolean> {
  const { journal } = request;
  if (Object.values(journal).every((rows) => rows.length === 0)) return true;
  request.journal = emptyJournal();
  let valid = !request.failed;
  if (valid) {
    try {
      valid = await prisma.$transaction(async (tx) => {
        const people = await peopleIn(tx, journal);
        if (people.length === 0) return true;
        if (!(await stillValid(tx, request, people))) return false;
        await activatePasswords(tx, journal);
        return true;
      });
    } catch (error) {
      reportSentryError(error, { subsystem: "auth", op: "sign-in-gate" });
      valid = false;
    }
  }
  if (!valid) {
    request.refused = true;
    try {
      await stampSessionEnds(
        await prisma.$transaction((tx) => removeWritten(tx, journal)),
      );
    } catch (error) {
      // For the next call, which an unexpected error always makes.
      request.journal = journal;
      throw error;
    }
  }
  return valid;
}

/**
 * Called while a request runs; answers, once its response is sent, whether what it wrote may be
 * used. The mail with a reset link or a code waits for this.
 */
export async function passesGateLater(): Promise<() => Promise<boolean>> {
  const request = await current.get();
  return async () => {
    await settle(request);
    return !request.refused;
  };
}

const SIGN_IN_ENDED = {
  code: "SIGN_IN_ENDED",
  message: "Please sign in again.",
};

/** Answers that don't tell whether the address has an account, and must not take longer when it has one. */
const SETTLED_LATER = new Set([
  "/sign-up/email",
  "/request-password-reset",
  "/email-otp/send-verification-otp",
]);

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
            request.later = true;
            void scheduleAfter(() => settle(request), "auth:sign-in-gate");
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
      const request = await current.get();
      valid = request.later || (await settle(request));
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
