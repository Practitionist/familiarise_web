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
