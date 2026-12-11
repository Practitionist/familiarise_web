import { databaseTarget } from "../../scripts/ci/database-target";

/** The production Supabase project: the seed never writes to it. */
export const PRODUCTION_PROJECT_REF = "pzmbxqdgibfkhjwzeprf";

/**
 * Why the seed may not write through `url`, or null when it may. On Supabase the operator
 * confirms the project ref, because one pooler host serves many projects; elsewhere the host.
 */
export function seedTargetRefusal(
  url: string | undefined,
  confirm: string | undefined,
): string | null {
  const target = url ? databaseTarget(url) : null;
  if (!target) return "DATABASE_URL is missing or does not name one database.";
  if (target.project === PRODUCTION_PROJECT_REF)
    return "DATABASE_URL is the production project; the seed never writes there.";
  const expected = target.project ?? new URL(url as string).hostname;
  if (confirm !== expected)
    return target.project
      ? "set SEED_TARGET_CONFIRM to the Supabase project ref in DATABASE_URL to confirm this database."
      : "set SEED_TARGET_CONFIRM to the host in DATABASE_URL to confirm this database.";
  return null;
}
