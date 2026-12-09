/**
 * Inserts one row into a table with foreign-key triggers off, every other NOT
 * NULL relaxed and every other CHECK dropped, inside the caller's rolled-back
 * transaction, so only the constraint or type under test can refuse it.
 */
import { randomUUID } from "node:crypto";

import type { Tx } from "../../lib/prisma";

export type Values = Record<string, unknown>;

const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;

export async function relaxedInsert(
  tx: Tx,
  table: string,
  values: Values,
  keepConstraint: string | null = null,
) {
  await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = replica`);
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
  const others = await tx.$queryRawUnsafe<{ conname: string }[]>(
    `SELECT conname FROM pg_constraint
      WHERE conrelid = to_regclass($1) AND contype = 'c' AND conname <> $2`,
    quote(table),
    keepConstraint ?? "",
  );
  for (const { conname } of others) {
    await tx.$executeRawUnsafe(
      `ALTER TABLE ${quote(table)} DROP CONSTRAINT ${quote(conname)}`,
    );
  }
  // Every primary-key column the case does not name gets a fresh id.
  const keys = await tx.$queryRawUnsafe<{ column_name: string }[]>(
    `SELECT a.attname AS column_name
       FROM pg_index i
       JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey)
      WHERE i.indrelid = to_regclass($1) AND i.indisprimary`,
    quote(table),
  );
  const generated = Object.fromEntries(
    keys
      .map((k) => k.column_name)
      .filter((name) => !(name in values))
      .map((name) => [name, randomUUID()]),
  );
  const row = { ...generated, ...values };
  const columns = Object.keys(row);
  await tx.$executeRawUnsafe(
    `INSERT INTO ${quote(table)} (${columns.map(quote).join(", ")})
     VALUES (${columns.map((_, i) => `$${i + 1}`).join(", ")})`,
    ...Object.values(row),
  );
}
