/**
 * Inserts a row with every other NOT NULL relaxed and every CHECK dropped,
 * inside the caller's rolled-back transaction, but with foreign keys still
 * enforced, so only the relation under test can refuse it.
 */
import { randomUUID } from "node:crypto";

import type { Tx } from "../../lib/prisma";

const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;

/** Inserts one row of `table` carrying `values`; returns its generated id. */
export async function fkInsert(
  tx: Tx,
  table: string,
  values: Record<string, unknown>,
): Promise<string> {
  const notNull = await tx.$queryRawUnsafe<{ column_name: string }[]>(
    `SELECT a.attname AS column_name
       FROM pg_attribute a
      WHERE a.attrelid = to_regclass($1) AND a.attnum > 0 AND NOT a.attisdropped
        AND a.attnotnull
        AND NOT EXISTS (
          SELECT 1 FROM pg_index i
           WHERE i.indrelid = a.attrelid AND i.indisprimary AND a.attnum = ANY (i.indkey)
        )`,
    quote(table),
  );
  for (const { column_name } of notNull) {
    await tx.$executeRawUnsafe(
      `ALTER TABLE ${quote(table)} ALTER COLUMN ${quote(column_name)} DROP NOT NULL`,
    );
  }
  const checks = await tx.$queryRawUnsafe<{ conname: string }[]>(
    `SELECT conname FROM pg_constraint WHERE conrelid = to_regclass($1) AND contype = 'c'`,
    quote(table),
  );
  for (const { conname } of checks) {
    await tx.$executeRawUnsafe(
      `ALTER TABLE ${quote(table)} DROP CONSTRAINT ${quote(conname)}`,
    );
  }
  const id = randomUUID();
  const columns = ["id", ...Object.keys(values)];
  await tx.$executeRawUnsafe(
    `INSERT INTO ${quote(table)} (${columns.map(quote).join(", ")})
     VALUES (${columns.map((_, i) => `$${i + 1}`).join(", ")})`,
    id,
    ...Object.values(values),
  );
  return id;
}
