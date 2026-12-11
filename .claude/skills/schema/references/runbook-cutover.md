# Runbook: the cutover to versioned migrations

This is the ordered checklist for the day this repository stops using
`prisma db push` and starts using Prisma Migrate. It is **(planned)**: none of it
has been run. Steps marked **[O]** are owner-only; an agent never runs them,
because every one of them writes to or configures a database project
(root `AGENTS.md` section 2.3). The decision and the freeze table behind it are in
`docs/prisma/02-schema-freeze-and-migration-cutover.md`; this file is the
operational order.

## The checklist

The plan is a rebuild, not an in-place baseline (owner decision, 8 December 2026):
production is a **new company-owned Mumbai Pro Supabase project** built by
`migrate deploy`, and today's project is rebuilt from the same history and
reseeded as **dev and previews**. Nothing is marked applied by hand.

1. **Sign the baseline calls. [O]** The owner accepts or rejects each drop, add,
   rename and type change in `docs/prisma/03-baseline-changes-overview.md` to
   `docs/prisma/06-baseline-accepted-items.md` (they supersede the freeze table in
   section 9 of `docs/prisma/02-schema-freeze-and-migration-cutover.md` where they
   differ).
2. **Land the shape changes on the integration branch.** Every baseline pull
   request squash-merges, after review and CI, into the long-lived
   `feat/cutover-baseline` branch (the sub-pull-request pattern of
   `feature/enterprise`). Its previews and tests point at a throwaway or local
   Postgres 17, never at a shared project. There is no `db push` window.
3. **Rehearse in a scratch container.** Never against a project.
   - Build a database from the migration history alone and catalog-diff it
     against a second scratch database built from `prisma/schema.prisma` plus the
     sidecars; the two must be identical.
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
   - CI gate test: record the `migrate status` output for a pending-only history
     and for a failed one, and confirm that pgfence passes a `DROP COLUMN` at
     `--max-risk high` and fails it at `--max-risk medium` (`ci-migrations.md`).
4. **Pin the Prisma version and add the guards.** `prisma` and every `@prisma/*`
   package are already pinned exactly to 7.10.1 in `package.json`. Add pgfence
   (`ci-migrations.md`) and the linear-history check (`conflicts.md`). Re-run this
   rehearsal on every Prisma bump.
5. **Generate `0_baseline` plus `migration_lock.toml`, and fold the sidecars into
   an idempotent migration.** Baseline with `migrate diff --from-empty --to-schema`
   (`prisma-mechanics.md`), from the schema, which carries no rename `@map` or `@@map`.
   Add one migration per sidecar object group after it
   (`sidecars-as-migrations.md`), each idempotent, so a rebuilt database has the
   money invariants and the overlap constraint.
6. **Create the production project and deploy. [O]** A new company-owned Mumbai
   Pro project; `npx prisma migrate deploy` builds it from history. Which seed
   phases production needs as reference data is an owner decision recorded in the
   launch tracker.
7. **Rebuild today's project as dev and previews. [O]** Take a manual `pg_dump`
   first and prove it restores (the Free plan takes no automatic backups), then
   reset the schema, run `migrate deploy` and the guarded seed
   (`docs/deployment/db-split-plan.md`).
   - Empty `LEDGER_FINDINGS_BASELINE` in
     `scripts/reconcile/ledger-findings-baseline.ts` in the same change: its
     entries name payments of the database being replaced, none of which exists
     after the rebuild (`docs/decisions/2026-12-08-uuidv7-row-ids.md`).
   - Until this step, never apply the baseline's sidecars to the shared
     database: their functions take `uuid` ids, and its id columns are `text`.
8. **Regenerate the mobile backend's Prisma schema. [O]** The mobile repository
   declares the same database in its own `backend/prisma/schema.prisma`. In the
   same window, regenerate it from the baseline (`prisma db pull` against the dev
   project, or a copy of `prisma/schema.prisma`), signalled through #3156, the
   tracking issue `familiarise_mobile#231` and the old-to-new names in
   `docs/api/wire-change-ledger.md`. Until it is regenerated,
   the mobile backend's reads of any renamed or dropped column fail.
9. **Add the GitHub secrets and merge `db-migrate.yml`. [O]** The design is
   `ci-migrations.md`.
10. **Decide the Netlify ordering. [O]** Pick one of the options in
    `ci-migrations.md`.
11. **Merge the integration branch and flip the environments. [O]** One reviewed
    pull request merges `feat/cutover-baseline` into `dev`, in the same window as
    steps 6 to 8. Point the production context at the new production project and
    previews, local and CI at the dev project, per the table in
    `docs/deployment/db-split-plan.md`.
12. **Remove `db:push` and rewrite the rules.** Delete the `db:push` scripts and
    the sidecar replay, rewrite root `AGENTS.md` section 2.3 and
    `prisma/AGENTS.md`, and rewrite `this-repo.md` in this skill, in the same
    pull request.
13. **Run the first contract rehearsal.** Use the Referral contract in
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
