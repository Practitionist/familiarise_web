-- Database-level settings. Every session must run in UTC: @prisma/adapter-pg drops
-- the offset of each timestamp it reads and writes, so another zone shifts every
-- instant. The transaction pooler drops start-up options and must never carry a
-- session-level SET, so the database default is the one setting every backend sees.
--
-- Applies to NEW sessions only; reconnect (or restart the app) after applying.
-- Names the current database, so the same file serves ci, local and Supabase.
-- Checked by scripts/ci/check-db-sidecars.ts. Runs inside the applier's transaction.
DO $$
BEGIN
  EXECUTE format('ALTER DATABASE %I SET timezone TO %L', current_database(), 'UTC');
END
$$;
