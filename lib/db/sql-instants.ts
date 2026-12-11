/**
 * Raw-SQL instants that do not depend on a column's type or the session's zone.
 *
 * `@prisma/adapter-pg` binds a `Date` as its UTC wall time with no offset, which
 * Postgres reads in the session's zone, and `col AT TIME ZONE 'UTC'` turns a
 * plain timestamp into a timestamptz but a timestamptz into a plain timestamp.
 * Comparing epoch seconds avoids both: no bound `Date`, no zone conversion.
 */
import { Prisma } from "@prisma/client";

/**
 * Epoch seconds of a timestamp expression: the stored instant of a timestamptz,
 * and of a plain timestamp its wall time read as UTC, which is how this
 * repository stores one.
 */
export const epochOf = (expr: Prisma.Sql) =>
  Prisma.sql`EXTRACT(EPOCH FROM ${expr})`;

/** SQL for the IST calendar day (`YYYY-MM-DD`) of a timestamp expression, read through its epoch. */
export const istDayOf = (expr: Prisma.Sql) =>
  Prisma.sql`to_char(to_timestamp(${epochOf(expr)}) AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD')`;

/** An instant bound as epoch seconds (`numeric`), never as a `Date`. */
export const epochParam = (at: Date) =>
  Prisma.sql`${at.getTime() / 1000}::numeric`;
