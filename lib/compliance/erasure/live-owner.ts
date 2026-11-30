import { Prisma } from "@prisma/client";

import prisma, { type Tx } from "@/lib/prisma";

/**
 * Share-locks the user's row while the user is not erased; false once erased or gone.
 * The scrub updates that row first, so a commit holding this lock lands before the scrub's reads or is refused.
 */
export async function lockUnerasedUserTx(
  tx: Tx,
  userId: string,
): Promise<boolean> {
  const rows = await tx.$queryRaw<{ id: string }[]>(
    Prisma.sql`SELECT u."id" FROM users u WHERE u."id" = ${userId} AND u."erasedAt" IS NULL FOR SHARE`,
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
