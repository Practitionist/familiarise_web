-- Database-level settings. Every session must run in UTC: @prisma/adapter-pg drops
-- the offset of each timestamp it reads and writes, so another zone shifts every
-- instant. The transaction pooler drops start-up options and must never carry a
-- session-level SET, so the database default is the one setting every backend sees.
--
-- Applies to NEW backend sessions only. A backend opened earlier keeps its zone, and
-- the pooler reuses backends across clients, so an app restart alone can reuse one:
-- recycle the pooler's backends, or apply this before any traffic on a new database.
-- Names the current database, so the same file serves ci, local and Supabase.
-- Checked by scripts/ci/check-db-sidecars.ts. Runs inside the applier's transaction.
DO $$
BEGIN
  EXECUTE format('ALTER DATABASE %I SET timezone TO %L', current_database(), 'UTC');
END
$$;
