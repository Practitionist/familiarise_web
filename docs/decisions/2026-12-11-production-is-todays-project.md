# ADR: Production is today's project, and the e2e project becomes dev

- **Status**: Accepted by the owner on 11 December 2026, and carried out on 11 and 12 December 2026 with one change for production: see "What actually happened (12 December 2026)" below. The sections before it are the decision as made.
- **Date**: 2026-12-11
- **Author**: Platform engineering
- **Related**: [the database split plan](../deployment/db-split-plan.md) (the steps, the environment table and the verification); [the schema freeze and cutover plan](../prisma/02-schema-freeze-and-migration-cutover.md); `.claude/skills/schema/references/runbook-cutover.md`; [Gate 1 of the go-live checklist](../finance/70-operations/07-go-live-checklist.md#gate-1-a-separate-production-database-before-the-live-razorpay-keys); [the migration cutover tooling decision](./2026-12-08-migration-cutover-tooling.md)
- **Supersedes**: the owner decisions of 2 December, 7 December and 8 December 2026 that made production a new, empty, company-owned project in Mumbai and rebuilt today's project as dev.

## Context

Production, deploy previews, the `dev` branch deploy, local checkouts and CI all read and write one Supabase project, `familiarise`, which runs Postgres 15.8. A second project, `familiarise-e2e`, already runs Postgres 17.12 and holds only test data. The cutover to versioned migrations builds a database from a history of migrations, so either project can be built from empty.

The earlier decision made production a new project. That meant a new set of connection strings, API keys and storage buckets for production, a new set of vendor settings that name them, and a dev project (today's) that stayed on Postgres 15 while production ran 17.

## Decision

1. **Today's project, `familiarise`, becomes production.** It is backed up, the backup is proven to restore, the database and the test files in storage are wiped, the `pgjwt` extension is removed, and the project is upgraded in place from Postgres 15 to 17 while it is empty. Then the database time zone is set to UTC, the Data API is switched off, and `migrate deploy` builds it through the approved workflow.
2. **`familiarise-e2e` becomes dev.** It is reset, gets rehearsal 9, and is renamed `familiarise-dev`. Deploy previews, the `dev` branch deploy, every local checkout, CI and the Supabase MCP configuration use it.
3. **Dev goes first.** Production is untouched until dev is healthy and the owner says go. The Pro upgrade of the Supabase organisation is the first production step.
4. **The wipe is the point of no return.** Before it, nothing in production has changed. After it, the way back is restoring the proven backup and redeploying the previous build.
5. **Production loads only the reference data it needs**, which the owner picks. It never receives the synthetic seed.

6. **The whole site is fenced at the host from before the final backup until Gate 1 has passed.** Netlify's basic password on all deploys, the paused job fleet, the Data API off, the mobile backend stopped and a read-only check that no other session is connected before the dump. The steps, and which vendor webhooks fail meanwhile, are in "The production fence" of `.claude/skills/schema/references/runbook-cutover.md`.

## Consequences

- **Easier.** Production keeps its project, so its connection strings, API keys and storage buckets do not change. The Netlify production context, the vendor settings that name the project and the mobile backend's database URL stay as they are. The dev contexts change instead, and dev is test data. Both projects end on Postgres 17, so dev rehearses production's engine.
- **Harder.** Production is the project that held the test rows. The wipe must be complete, and Gate 1 of the go-live checklist must be proven after it, because a surviving test earning could be paid by the first live batch.
- **Pro plan first.** The organisation must be on the Pro plan before production is touched, which also gives production daily backups.
- **Facts found while writing the plan, each stated in the split plan.** A passing rehearsal 9 leaves the tables built but no `_prisma_migrations` rows, because the script applies the rendered SQL with plain queries (`scripts/db/rehearsal-9-supabase.ts`), so dev is reset once more and built through `db-migrate.yml`. That workflow runs only from the branch it is dispatched on (`prod` for production), so `dev` is merged into `prod` before it is dispatched. The maintenance window is a database row, so the wipe deletes it and the plan publishes it again once the first operator account exists.

## Alternatives rejected

- **Fencing with the application's own maintenance mode.** `lib/maintenance-edge.ts` lets `/api/auth/` through even when OFFLINE, so a sign-up still writes; removing that exemption would lock the administrators out too. The maintenance window is a row in the database that the wipe deletes, and an old production deploy's permanent URL keeps its own copy of the rules.
- **A password on non-production deploys only, or on the production domain only.** The first leaves production open, and the second leaves the permanent URLs of earlier production deploys, whose functions reach the same database.
- **A new production project.** The previous plan. It changes every production connection string, API key and bucket, adds a second set of production vendor settings to keep in step, and leaves dev (today's project) on Postgres 15 while production runs 17.
- **Wipe today's project to become dev.** Today's project would stay on Postgres 15 and `familiarise-e2e`, or another new project, would become production. Dev would then not run the engine production runs, so a rehearsal on dev would prove less about production, and production would still need new keys.
- **Supabase branching.** A persistent branch costs about $0.01344 per branch-hour, which is about $9.81 for a 730-hour month, and the Spend Cap and compute credits do not cover it. A GitHub-connected branch builds its schema from repository migrations, which this repository does not have until the cutover, and a dashboard-created branch is in public alpha. The two-project plan costs about the same and works today. Revisit branching after the cutover, because it then also gives per-pull-request databases.

## What actually happened (12 December 2026)

This section was added after the cutover. The decision above is left as it was made.

- **Dev.** The owner created a new project, `familiarise-dev`, instead of resetting and renaming `familiarise-e2e`, which was paused. Rehearsal 9 passed on it, it was reset, `db-migrate.yml` built it from `dev`, the owner seeded it, and every dev context, the repository-level GitHub secrets and the local `.env` files moved to it first.
- **Production did not keep today's project.** The backup was taken and proven (a `pg_dump` restored with every row: 191 tables) and the project was wiped. The owner then had the old `familiarise` project **deleted** and created a new one, `familiarise-prod` (Postgres 17.12, Mumbai, UTC). `db-migrate.yml`, dispatched from `prod` and approved by the owner, built it with the 16 migrations on `prod`. Decision 1's in-place upgrade and `pgjwt` removal were therefore not needed, and the "Easier" consequence did not hold: production's connection strings, API keys, pooler host and storage buckets all changed.
- **No fence.** Decision 6's site password was not used. There were no real users, and every payment was in Razorpay's test mode, so a row written during the window could not be a real obligation.
- **Pro plan later.** Decision 3's Pro upgrade waits for go-live; daily backups start with it.
- **Reference data.** Production received the TDS rates, the cancellation policy and the first admin account, created by the owner with `scripts/bootstrap-admin.ts`. Gate 1 of the go-live checklist returned nothing.
- **The Data API is off on both projects.**
- **What a new project costs.** A recreated project has a new ref, new keys and a new pooler host, so every setting that names it must move: the Netlify production context, the `database-production` GitHub environment, the mobile backend and the code constants that name the production ref. Lesson 13 in [what the database cutover taught us](../prisma/09-cutover-lessons.md) lists them.
- **The push workflow was retired the same day.** The `db:push` scripts, the sidecar replay and the push-era gates were deleted, and every schema change is now a migration applied by `db-migrate.yml` (`.claude/skills/schema/references/this-repo.md`).

## Verification

The split plan's verification section lists the reads in order: the migration status and the sidecar check, the time zone through both connection strings, the project references per Netlify context, the health route, the preview refusing jobs, and Gate 1's queries on production after the wipe and the build.

## Not verified here

Vendor behaviour was read from Supabase's documentation on 11 December 2026 (the in-place upgrade and the `pgjwt` deprecation), not run: the upgrade downtime on this project, the Data API toggle's exact location in the dashboard. Whether the maintenance control can be used while the platform is OFFLINE rests on `lib/maintenance-edge.ts` letting `/api/admin/maintenance` through, not on a run.
