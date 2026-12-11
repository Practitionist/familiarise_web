import * as z from "zod";

/**
 * The one rule for what a record id looks like: a uuid in a native `uuid` column. A junk id is refused
 * here, because the database raises on a malformed uuid instead of matching no row.
 */
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isId(value: string): boolean {
  return UUID_RE.test(value);
}

/** The id no row holds: a filter on it matches nothing, where any non-uuid text would raise. */
export const NO_ROW_ID = "00000000-0000-0000-0000-000000000000";

const ID_INVALID_MESSAGE = "Must be a valid id";

export const idSchema = z
  .string()
  .refine(isId, { message: ID_INVALID_MESSAGE });

/** The id a search term names, in its stored form (uuids are stored lowercase), or null. */
export function searchId(term: string): string | null {
  return UUID_RE.test(term) ? term.toLowerCase() : null;
}
