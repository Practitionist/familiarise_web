/** Runs `fn` in one transaction and rolls it back, so DDL and fixtures never outlive the test. */
import prisma, { type Tx } from "../../lib/prisma";

class RolledBack<T> extends Error {
  constructor(readonly value: T) {
    super("rolled back by the test");
  }
}

export async function inRolledBackTransaction<T>(
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  try {
    await prisma.$transaction(
      async (tx) => {
        throw new RolledBack(await fn(tx));
      },
      { timeout: 20_000 },
    );
  } catch (error) {
    if (error instanceof RolledBack) return error.value as T;
    throw error;
  }
  throw new Error("unreachable: the transaction always throws");
}

/** Converts a plain timestamp column to the cutover's type, for this transaction only. */
export const toTimestamptz = (table: string, column: string) =>
  `ALTER TABLE "${table}" ALTER COLUMN "${column}" TYPE timestamptz(3) USING "${column}" AT TIME ZONE 'UTC'`;

/** Converts a timestamp column to the cutover's calendar-day type, for this transaction only. */
export const toDate = (table: string, column: string) =>
  `ALTER TABLE "${table}" ALTER COLUMN "${column}" TYPE date USING "${column}"::date`;
