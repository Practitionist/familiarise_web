import { Prisma } from "@prisma/client";

import type { Tx } from "@/lib/prisma";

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
