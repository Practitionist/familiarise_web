import { APIError } from "better-auth/api";
import prisma from "@/lib/prisma";
import { isUnerasedUser } from "@/lib/compliance/erasure/live-owner";
import { stampSessionEnds } from "@/lib/auth/session-access-log";
import { revokeSessionById } from "@/lib/auth/session-revoke";

/** What signing in answers for an account that no longer exists. */
export const accountGoneError = () =>
  new APIError("NOT_FOUND", {
    code: "USER_NOT_FOUND",
    message: "User not found",
  });

/**
 * Removes a provider link just written for an account that has been erased. Linking from settings
 * opens no session, so `refuseErasedSession` never sees it. After the insert, for the same reason.
 * True when the link was removed.
 */
export async function removeErasedAccountLink(account: {
  userId: string;
  providerId: string;
}): Promise<boolean> {
  if (account.providerId === "credential") return false;
  if (await isUnerasedUser(account.userId)) return false;
  await prisma.account.deleteMany({ where: { userId: account.userId } });
  return true;
}

/**
 * Ends a session just created for an account that has been erased, and refuses the sign-in.
 * Runs after the insert, never before: the insert waits for an erasure under way, so a session
 * committed ahead of one is deleted by it and a later one is seen here. `live` is the answer the
 * access log's own insert read; null (nothing logged) costs one read of the account.
 */
export async function refuseErasedSession(
  session: { id: string; userId: string },
  live: boolean | null,
): Promise<void> {
  if (live ?? (await isUnerasedUser(session.userId))) return;
  const { ended } = await revokeSessionById(prisma, session.userId, session.id);
  await stampSessionEnds(ended, { forgetUser: true });
  // A provider link this sign-in wrote also landed after the erasure had deleted the others.
  await prisma.account.deleteMany({ where: { userId: session.userId } });
  throw accountGoneError();
}
