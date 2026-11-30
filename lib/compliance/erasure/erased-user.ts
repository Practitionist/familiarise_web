import { Prisma } from "@prisma/client";
import { z } from "zod";
import type { Tx } from "@/lib/prisma";

const ErasedRowsSchema = z.array(z.object({ erasedAt: z.date().nullable() }));

/**
 * Whether the account is erased or gone, read under a share lock on the user's
 * row. An erasure's first write then waits for this transaction, and a
 * Serializable transaction that began before an erasure committed fails this
 * read and is retried, so the caller never acts on a stale answer.
 */
export async function isUserErasedForShare(
  tx: Pick<Tx, "$queryRaw">,
  userId: string,
): Promise<boolean> {
  const [row] = ErasedRowsSchema.parse(
    await tx.$queryRaw(
      Prisma.sql`SELECT "erasedAt" FROM users WHERE "id" = ${userId} FOR SHARE`,
    ),
  );
  return !row || row.erasedAt !== null;
}
