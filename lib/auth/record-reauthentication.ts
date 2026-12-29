import prisma from "@/lib/prisma";

/**
 * Stamps the session as freshly proven (lib/auth/step-up.ts). Call it only right
 * after the password, and for an operator the second factor, was checked.
 * False when the session ended meanwhile.
 */
export async function recordReauthentication(
  sessionId: string,
  userId: string,
): Promise<boolean> {
  const { count } = await prisma.session.updateMany({
    where: { id: sessionId, userId },
    data: { reauthenticatedAt: new Date() },
  });
  return count === 1;
}
