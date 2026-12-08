import { z } from "zod";

/**
 * The one rule for what a record id looks like. Today's rows carry Prisma cuids and uuids; after the
 * UUIDv7 cutover every id is a uuid, and CUID_RE goes so a junk id is refused before a uuid column throws.
 */
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Prisma `cuid()` (v1, 25 chars) and the 24-char v2 shape. */
const CUID_RE = /^[a-z][a-z0-9]{23,24}$/;

export function isId(value: string): boolean {
  return UUID_RE.test(value) || CUID_RE.test(value);
}

const ID_INVALID_MESSAGE = "Must be a valid id";

export const idSchema = z
  .string()
  .refine(isId, { message: ID_INVALID_MESSAGE });
