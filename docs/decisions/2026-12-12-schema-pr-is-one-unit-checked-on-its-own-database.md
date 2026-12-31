# ADR: A schema pull request is one unit, and its UI is checked on a database built from its own migrations

- **Status**: Accepted by the owner on 2026-12-12.
- **Date**: 2026-12-12
- **Author**: Platform engineering
- **Related**: [CI Build on a throwaway database](2026-12-12-ci-build-on-a-throwaway-database.md); [Check a schema pull request's UI locally](../prisma/10-check-a-schema-pr-locally.md); [Supabase preview branches for schema pull requests](../prisma/02-how-a-migration-ships.md#41-a-preview-branch-for-each-schema-pull-request-planned); [Migration conflicts between branches](../../.claude/skills/schema/references/conflicts.md); [Migrations on this repository's CI](../../.claude/skills/schema/references/ci-migrations.md).
- **Supersedes**: the "branching: not recommended here" stance in `.claude/skills/schema/references/supabase.md`, for preview branches only. Persistent branches stay rejected, as in `docs/deployment/db-split-plan.md`.

## Context

Since the cutover, a schema change is a folder in `prisma/migrations`. After the pull request merges into `dev`, the owner dispatches `db-migrate.yml`, which applies the folder to the dev project. A preview deploy reads the dev project, so until that dispatch it runs the pull request's code against a database that lacks the pull request's columns. The preview of a schema pull request therefore cannot show the screen the change is for, and the owner has had to merge a schema pull request to see it.

Two ways out looked tempting and were refused. One is to apply the migration to the dev project before the merge, so the preview works; then every open schema pull request edits the database every other preview and the `dev` deploy read. The other is "merge, test on dev, revert": Prisma Migrate has no automatic undo, and a reverted code change leaves the migration applied, so the database and the code disagree until someone writes a forward fix.

## Decisions

1. **A migration and the code that uses it are one unit.** They merge together in one pull request or not at all. A pull request's migration is never applied to the dev project, or to any shared database, before the pull request merges; `db-migrate.yml` after the merge is the only way a migration reaches either project. There is no "merge, test on dev, revert".
2. **Before merging a schema pull request, the owner checks its UI on a database built from that pull request's migrations.** Until the Supabase Pro upgrade at go-live that database is local: Postgres 17 on the owner's Mac, built by `npm run db:schema-pr-local` (`scripts/dev/schema-pr-local-db.ts`), seeded by the owner, then `npm run dev` against it. The steps are in [Check a schema pull request's UI locally](../prisma/10-check-a-schema-pr-locally.md). CI's Build job already prerenders against a throwaway Postgres built from the pull request's migrations ([record](2026-12-12-ci-build-on-a-throwaway-database.md)), which proves every table and column the prerendered pages name exists; it does not show a screen to a person.
3. **At Pro, Supabase preview branches serve pull requests that touch `prisma/migrations` only.** The Netlify deploy-preview build creates a branch of the dev project through the Supabase Management API, runs `prisma migrate deploy` and the seed on it, and points that preview at it. The safety nets are: the branch is deleted when its pull request closes; a daily sweep deletes any branch whose pull request is closed or that is older than 7 days; the ops digest lists the open branches; and no more than 5 exist at once. A branch costs $0.01344 per branch-hour on the default Micro compute, and the Spend Cap does not cover branches, so the 5 and the 7 days are the only brakes. The exact calls, with their sources, are in [Supabase preview branches for schema pull requests](../prisma/02-how-a-migration-ships.md#41-a-preview-branch-for-each-schema-pull-request-planned). **No workflow is built yet**; it is switched on at Pro.
4. **Several schema pull requests merge one at a time.** The others merge `dev` in and, when their migration folder now sorts before the newest folder on `dev`, rename it to a later timestamp with `git mv` (`conflicts.md`, rule 3). The check that enforces the sort order is the step "Migration history gate" in the `checks` job ("Lint, TypeScript & guards") of `.github/workflows/ci.yaml`, which runs `scripts/ci/check-migrations.ts` against `origin/<base>` on a pull request. It fails with "`<folder>` sorts before `<base>`'s newest migration; rename it to a later timestamp". It also fails when a folder the base has is edited or deleted, and when the migrations do not produce `prisma/schema.prisma`. It runs only when the pull request changes `prisma/` or the files the `db` filter of that job lists. It does not make the pull requests wait for each other: `dev` has no required status check or up-to-date rule today, so one at a time is the merger's rule, and the check is what notices a stale order, on the next push or merge into the pull request.

## Consequences

- A schema pull request is reviewed with its screen. The owner's local check replaces the merge-then-look habit, and the dev project never carries a migration whose code is not on `dev`.
- A pull request that the local check rejects is closed or amended; nothing was applied anywhere, so there is nothing to undo.
- The local check proves the UI and the migrations on an empty seeded database. It does not prove behaviour on live data, the transaction pooler, Supabase roles (`anon` and `authenticated` do not exist locally, so the data API lockdown migration takes its no-role branch) or vendor calls, because `.env` keeps its vendor keys. Money flows are not exercised this way.
- At Pro the monthly bill gains up to $49.06 in the worst case (5 branches kept for 730 hours); with the 7-day rule one branch costs at most $2.26.
- `prisma/AGENTS.md` and the schema skill state rules 1, 2 and 4; the preview-branch rule waits for the workflow.

## Deprecated & Superseded Approaches

- **Apply the migration to dev first, so the preview works.** Refused: a shared database cannot carry every open pull request's migration, and a migration that never merges stays applied.
- **Merge, test on dev, revert.** Refused: Prisma Migrate has no automatic undo, and the revert does not remove the migration.
- **"Branching: not recommended here"** (`.claude/skills/schema/references/supabase.md`, written when the repository had no versioned migrations): superseded for preview branches at Pro, because branches then give each schema pull request its own database. Persistent branches and a branch of the production project remain rejected.
