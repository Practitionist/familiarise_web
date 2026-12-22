import { Prisma } from "@prisma/client";

import prisma, { type Tx } from "@/lib/prisma";

const ROW_LOCK = {
  key: Prisma.sql`FOR KEY SHARE`,
  share: Prisma.sql`FOR SHARE`,
  write: Prisma.sql`FOR NO KEY UPDATE`,
} as const;

/**
 * Locks the user's row while the user is not erased; false once erased or gone.
 * The scrub updates that row first, so a commit holding this lock lands before the scrub's reads or is refused.
 * `write` is for a commit that then updates this row: two share holders upgrading to a write would deadlock.
 * `key` is for a commit that makes or brings back a membership, as its first statement: the lock its foreign key
 * takes anyway, in the scrub's order (user, then membership), so only a change of the account's identity waits.
 */
export async function lockUnerasedUserTx(
  tx: Tx,
  userId: string,
  mode: keyof typeof ROW_LOCK = "share",
): Promise<boolean> {
  const rows = await tx.$queryRaw<{ id: string }[]>(
    Prisma.sql`SELECT u."id" FROM "User" u WHERE u."id" = ${userId} AND u."erasedAt" IS NULL ${ROW_LOCK[mode]}`,
  );
  return rows.length === 1;
}

/**
 * False once the user is erased or gone. A commit asks first, so an erased owner gets no
 * replay answer and no storage work; the share lock above still decides the write.
 */
export async function isUnerasedUser(userId: string): Promise<boolean> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { erasedAt: true },
  });
  return user !== null && !user.erasedAt;
}
