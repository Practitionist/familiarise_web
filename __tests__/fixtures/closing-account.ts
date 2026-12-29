/** The share-locked read of the learner's account that every booking door makes in its own transaction. */
import type { Prisma } from "@prisma/client";

const isAccountRead = (statement: unknown): boolean =>
  (statement as Prisma.Sql).sql.includes('"ErasureRequest"');

/** A `$queryRaw` whose account read says the learner's account is being erased; any other read gets `otherwise`. */
export const closingAccountRead =
  (otherwise: (statement: unknown) => unknown = () => []) =>
  async (statement: unknown): Promise<unknown> =>
    isAccountRead(statement) ? [{ closing: true }] : otherwise(statement);
