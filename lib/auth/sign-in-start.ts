/** Ending all sessions also ends the sign-ins under way: docs/authentication/ending-sign-ins.md. */
import { randomBytes } from "node:crypto";
import { defineRequestState, hasRequestState } from "@better-auth/core/context";
import { APIError } from "better-auth/api";
import { deleteSessionCookie } from "better-auth/cookies";
import type { AuthHookContext } from "@/lib/auth/security-event-hook";
import {
  stampSessionEnds,
  type EndedSessions,
} from "@/lib/auth/session-access-log";
import {
  revokeAllUserSessions,
  revokeSessionById,
} from "@/lib/auth/session-revoke";
import { reportSentryError } from "@/lib/observability/report";
import prisma, { type PrismaLike } from "@/lib/prisma";

interface SignInStart {
  /** What had committed when the request began. */
  snapshot: string | null;
  /** The revocations the request itself made. */
  own: string[];
  /** Something it wrote came too late and was removed. */
  refused: boolean;
}
const start = defineRequestState<SignInStart>(() => ({
  snapshot: null,
  own: [],
  refused: false,
}));

/** Reads a session on every page and writes none, so it needs no start. */
const READ_ONLY_PATHS = new Set(["/get-session", "/ok", "/error"]);

/** First thing in every auth request, before it reads a credential. */
export async function noteSignInStart(path: string | undefined): Promise<void> {
  if (READ_ONLY_PATHS.has(path ?? "") || (await start.get()).snapshot) return;
  const [{ snapshot }] = await prisma.$queryRaw<{ snapshot: string }[]>`
    SELECT pg_current_snapshot()::text AS snapshot`;
  await start.set({ snapshot, own: [], refused: false });
}

/**
 * Whether the request began after the person's sessions were last ended. FOR SHARE waits for a
 * revocation that has not committed. No request lasts an hour, so an older revocation is never
 * asked about, and transaction numbers that a restored database counts afresh lock nobody out.
 */
export async function signInStillValid(
  db: PrismaLike,
  userId: string,
): Promise<boolean> {
  if (!(await hasRequestState())) return false;
  const { snapshot, own } = await start.get();
  if (!snapshot) return false;
  const [row] = await db.$queryRaw<{ valid: boolean }[]>`
    SELECT CASE
      WHEN "signInsEndedByTx" IS NULL THEN true
      WHEN "signInsValidFrom" < clock_timestamp() - interval '1 hour' THEN true
      WHEN "signInsEndedByTx" = ANY(${own}::text[]) THEN true
      ELSE pg_visible_in_snapshot("signInsEndedByTx"::xid8, ${snapshot}::pg_snapshot)
    END AS valid
    FROM "User" WHERE "id" = ${userId}
    FOR SHARE`;
  return row?.valid === true;
}

export const SIGN_IN_ENDED = "SIGN_IN_ENDED";
const signInEndedError = () =>
  new APIError("UNAUTHORIZED", {
    code: SIGN_IN_ENDED,
    message: "Please sign in again.",
  });

/** As `signInStillValid`, with a failed check refused as well. */
async function stillValidOrRefuse(userId: string): Promise<boolean> {
  try {
    return await signInStillValid(prisma, userId);
  } catch (error) {
    reportSentryError(error, { subsystem: "auth", op: "sign-in-still-valid" });
    return false;
  }
}

/** Right after a session is written: ends it when the person's sessions were ended since the request began. */
export async function refuseEndedSignIn(session: {
  id: string;
  userId: string;
}): Promise<void> {
  if (await stillValidOrRefuse(session.userId)) return;
  const { ended } = await revokeSessionById(prisma, session.userId, session.id);
  await stampSessionEnds(ended);
  throw await refused();
}

/** Right after a password or provider link is added: removes it for the same reason. */
export async function refuseEndedSignInLink(account: {
  id: string;
  userId: string;
}): Promise<void> {
  if (await stillValidOrRefuse(account.userId)) return;
  await prisma.account.deleteMany({
    where: { id: account.id, userId: account.userId },
  });
  throw await refused();
}

/** The library swallows what a hook throws after a first company sign-in, so the answer is settled in `answerEndedSignIn`. */
async function refused(): Promise<APIError> {
  if (await hasRequestState()) {
    await start.set({ ...(await start.get()), refused: true });
  }
  return signInEndedError();
}

/**
 * `hooks.after`: a request whose session or link was removed answers so, without a cookie. A provider's
 * callback is a page load, so the person lands on the sign-in page.
 */
export async function answerEndedSignIn(ctx: AuthHookContext): Promise<void> {
  if (!(await start.get()).refused) return;
  ctx.context.setNewSession(null);
  deleteSessionCookie(ctx);
  if (ctx.path?.includes("/callback/")) {
    throw ctx.redirect(`/auth/signin?error=${SIGN_IN_ENDED}`);
  }
  throw signInEndedError();
}

/**
 * Ends all sessions from inside a request that goes on, and lets only what this request writes
 * afterwards pass. Refuses when the sessions were already ended by somebody else since it began.
 */
export async function endSessionsWithinRequest(
  userId: string,
): Promise<EndedSessions[]> {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${userId} FOR UPDATE`;
    if (!(await signInStillValid(tx, userId))) throw signInEndedError();
    const { ended } = await revokeAllUserSessions(tx, userId);
    const [{ id }] = await tx.$queryRaw<{ id: string }[]>`
      SELECT pg_current_xact_id()::text AS id`;
    const state = await start.get();
    await start.set({ ...state, own: [...state.own, id] });
    return ended;
  });
}

/** As above, in a request that has just written a password: a refused one must not leave it working. */
export async function endSessionsAfterNewPassword(
  userId: string,
): Promise<void> {
  try {
    await stampSessionEnds(await endSessionsWithinRequest(userId));
  } catch (error) {
    // Not a bcrypt hash, so no password matches it.
    const password = `!disabled:${randomBytes(32).toString("base64url")}`;
    await prisma.account.updateMany({
      where: { userId, providerId: "credential" },
      data: { password },
    });
    throw error;
  }
}
