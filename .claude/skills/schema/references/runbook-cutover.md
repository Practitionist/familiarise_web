# Runbook: the cutover to versioned migrations

This is the ordered checklist for the day this repository stops using
`prisma db push` and starts using Prisma Migrate. It is **(planned)**: none of it
has been run against a real project, and the tooling it names is built but
inert. Steps marked **[O]** are owner-only; an agent never runs them,
because every one of them writes to or configures the shared database
(root `AGENTS.md` section 2.3). The decision and the freeze table behind it are in
`docs/prisma/02-schema-freeze-and-migration-cutover.md`; this file is the
operational order.

## The checklist

1. **Sign the freeze table. [O]** The owner accepts or rejects each drop, rename
   and type change in `docs/prisma/02-schema-freeze-and-migration-cutover.md`.
2. **Take a manual dump and prove it restores, before any shape change. [O]**
   On the Free plan there are no automatic backups (`supabase.md`), and the
   freeze table can approve drops and type changes, so the push in step 3 has no
   other way back. Confirm the plan, run `pg_dump`, and restore the dump into a
   scratch container to prove it is usable.
3. **Land the shape changes with the last guarded `db push`. [O]** Run
   `npm run db:push` once, through its preflight, so the live database matches the
   frozen `prisma/schema.prisma`.
4. **Push freeze and zero-drift proof. [O]** Stop all pushes. Run
   `npx prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --script`
   and `npx tsx scripts/ci/check-db-live-drift.ts`; the only differences allowed
   are the reviewed sidecar entries in `prisma/sql/known-drift.json`.
5. **Rehearse in a scratch container.** Never against the shared database.
   - Rehearsals 1 and 2 are scripted, and CI runs them on every database pull
     request: build the history from empty (timed), build the old way (schema
     SQL plus every sidecar, no `db push`), and diff the two catalogs against
     `scripts/db/cutover-rehearsal-allowlist.json`. Run them locally with
     `scripts/dev/cutover-rehearsal.sh /tmp/rehearsal.log`, which starts and
     removes a `postgres:17` container in UTC. The expected last line is
     `catalog diff: 0 unexpected, 0 allowed, 0 stale allowlist entries`, and
     the `cutover-rehearsal:` line gives the build time
     (`docs/prisma/03-sidecars-to-migrations-plan.md`, section 8). After the
     hand edits in step 7, add each intended difference (the `btree_gist` move)
     to the allowlist and re-run.
   - Build a database from the migration history alone (steps 7 onward, run
     locally) and catalog-diff it against a fresh restore of the live
     database taken after step 3. This comparison against a live restore is not
     scripted yet.
   - Atomicity test: apply a migration whose second statement fails and record
     whether the first statement stayed committed. This settles the reported
     per-statement commit (`prisma-mechanics.md`). Then repeat it with the two
     statements wrapped in `BEGIN;` and `COMMIT;` and confirm the first is rolled
     back, which is what the constraint replacements in
     `sidecars-as-migrations.md` rely on.
   - `SET` versus `SET LOCAL` test: apply a migration that sets `lock_timeout`
     each way and read the setting from a second statement in the same file.
   - Partial-index test: declare one partial unique index in the schema and see
     whether `migrate diff` stays clean (`sidecars-as-migrations.md`).
   - `@ignore` test: see how Migrate treats an `@ignore`d column
     (`expand-contract.md`).
   - CI gate test: record the `migrate status` output for a pending-only history,
     a failed one and an unreachable database, and run `check-migrations.ts` and
     `migrate-gate.ts` (both modes) against them (`ci-migrations.md`). The
     2026-12-08 run is recorded in
     `docs/decisions/2026-12-08-migration-cutover-tooling.md`.
6. **Pin the Prisma version; the guards are already built.** `prisma` and every
   `@prisma/*` package are pinned exactly to 7.10.1 in `package.json`.
   `scripts/ci/check-migrations.ts`, `scripts/ci/migrate-gate.ts` and
   `.github/workflows/db-migrate.yml` are on `dev` and inert until
   `prisma/migrations/migration_lock.toml` exists (`ci-migrations.md`). Re-run
   this rehearsal on every Prisma bump.
7. **Generate `0_baseline` plus `migration_lock.toml`, and fold the sidecars into
   idempotent migrations.** Baseline with `migrate diff --from-empty --to-schema`
   (`prisma-mechanics.md`), after renames C and D. Then render the twelve
   `0_baseline_NN_*` domain migrations that follow it (decided 2026-12-08;
   one object per migration and one combined file were rejected) with
   `node_modules/.bin/tsx scripts/db/cutover-migration-plan.ts prisma/migrations`
   and make the five hand edits in
   `docs/prisma/03-sidecars-to-migrations-plan.md`, section 6. Each file is
   `BEGIN; SET LOCAL lock_timeout = '3s'; … COMMIT;`, and every trigger function
   pins `search_path`; `check-migrations.ts` fails the pull request otherwise.
   The refund-cap trigger carries its tightened body from the first migration.
   `btree_gist` moves to the `extensions` schema only after rehearsal 9 on a
   throwaway Supabase project confirms both exclusion constraints still
   resolve (decided 2026-12-08; keeping it in `public` was rejected). The planner's unit test has kept every sidecar statement placed since the
   tooling pull request, so the render needs no inventory work on the day.
8. **Create the production project in Mumbai, empty. [O]** Production is the
   new project, built from the history; today's shared project becomes
   development and previews (`docs/deployment/db-split-plan.md`). Nothing is
   marked applied with `resolve --applied` on a live database.
9. **Set UTC on the new project before any traffic. [O]** Run
   `ALTER DATABASE postgres SET timezone TO 'UTC';`, then the three read-only
   checks: the database setting (`pg_db_role_setting` for the database), the
   connecting role's own setting (`ALTER ROLE … SET timezone`, which must be
   absent or UTC), and `SHOW timezone` on a fresh session through the pooler.
   Record the three readings. This stays an owner statement, not a migration
   (decided 2026-12-08): it needs database-owner rights and must hold before
   traffic. A migration with a gate exception was rejected.
10. **Create the two environments, then deploy the history. [O]** In the
    repository settings, create `database-production` (deployment branch
    `prod`) and `database-dev` (deployment branch `dev`), each with the owner as
    required reviewer. Give each its own secrets `DIRECT_URL` (that project's
    session pooler, port 5432) and `NETLIFY_BUILD_HOOK_URL` (that branch's
    Netlify build hook), and the variable `DATABASE_PROJECT_REF` (that project's
    ref); never set the variable at repository level. Then dispatch
    `db-migrate.yml` from `prod` and approve it: it runs `migrate deploy` on the
    empty production project, `migrate status`, `check-db-sidecars.ts`, and the
    `prod` build hook (`ci-migrations.md`).
11. **The Netlify ordering is decided.** Once the lock file exists, the
    `production` and `branch-deploy` builds refuse to run while a migration is
    pending, and a `deploy-preview` warns and builds (`migrate-gate.ts --build`);
    `db-migrate.yml` fires the build hook after a deploy. `DIRECT_URL` must be
    set in every Netlify context's build environment: production at the
    production project, the others at the development project.
12. **Point previews, local and CI at the development project. [O]** That is
    today's shared project, per the table in `docs/deployment/db-split-plan.md`.
    It is rebuilt from the history at leisure.
13. **Remove `db:push` and rewrite the rules.** Delete the `db:push` scripts and
    the sidecar replay, rewrite root `AGENTS.md` section 2.3 and
    `prisma/AGENTS.md`, and rewrite `this-repo.md` in this skill, in the same
    pull request.
14. **Run the first contract rehearsal.** Use the Referral contract in
    `expand-contract.md` as the first real destructive change.

## When a migration fails

`migrate deploy` stops on the first failure, records the migration as failed, and
every later `migrate deploy` then refuses with `P3009`. If a statement failed
partway, the error is `P3018`. Do not re-run `migrate deploy` hoping it passes.

1. Run `npx prisma migrate status` and note the failed migration's name.
2. Inspect the database to see which of its statements committed. Because of the
   reported per-statement commit, assume some did until the rehearsal proves
   otherwise.
3. Choose the direction:
   - Most of it applied: finish the rest by hand with `psql "$DIRECT_URL"`, then
     `npx prisma migrate resolve --applied <name>`.
   - Little of it applied: undo the committed part by hand, then
     `npx prisma migrate resolve --rolled-back <name>`, fix the file and deploy
     again.
4. Run `npx prisma migrate status`, then `scripts/ci/check-db-sidecars.ts`.

A migration written idempotently with one object per file (`sidecars-as-migrations.md`)
usually needs only the rolled-back path followed by a plain re-run. The CI job
does not retry on its own (`ci-migrations.md`). Source:
[patching and hotfixing](https://www.prisma.io/docs/orm/v7/prisma-migrate/workflows/patching-and-hotfixing).
