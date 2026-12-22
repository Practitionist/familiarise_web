# ADR: The CI Build job prerenders against a throwaway database

- **Status**: Accepted by the owner on 2026-12-12. Ships in the pull request that adds this record. The `ENV_FILE` parts (decisions 3 and 5) are superseded by [CI in parallel jobs](2026-12-22-ci-parallel-on-free-public-runners.md): the Build job reads no secret.
- **Date**: 2026-12-12
- **Author**: Platform engineering
- **Related**: [CI's build reads no hosted database](../prisma/09-cutover-lessons.md), [Running migrations from CI](../../.claude/skills/schema/references/ci-migrations.md), [Schema freeze and migration cutover](../prisma/02-schema-freeze-and-migration-cutover.md)

## Context

`next build` prerenders the static and ISR pages, and some of them query the database. The Build job of `.github/workflows/ci.yaml` ran that build against the development database, through the `DATABASE_URL` and `DIRECT_URL` repository secrets. A pull request that renames or drops a table, or adds a column a prerendered page reads, therefore failed the Build job until the migration had run on the development database, and the migration runs only after the merge. The `OrgMembership` rename was blocked by exactly this.

## Worked example

A pull request renames the table `Membership` to `OrgMembership` and changes every reader. The `checks` job builds a throwaway Postgres from the pull request's migrations, so it passes. The old Build job built the pull request's code against the development database, which still had `Membership`: the first prerendered page that read `OrgMembership` failed with a missing relation, and the pull request could not turn green before the merge that would make it green. Now the Build job builds its own container from the same migrations, the page reads `OrgMembership` there, and the build passes. A pull request whose code reads a column that no migration adds still fails, with a missing column, which is the check working.

## Decisions

1. **The Build job gets its own database.** It starts the same `postgres:17` container as the `checks` job, runs `prisma migrate deploy` from the pull request's migrations and sets the database time zone to UTC, then builds against `localhost:5432/ci`.
2. **The start and wait steps are one composite action.** `.github/actions/postgres-17` holds the mirror fallback and the readiness check; the `checks` and `build` jobs both call it, once with phase `start` before the install and once with phase `wait` before the first connection. A change to the action runs the database checks.
3. **No hosted database credential reaches the Build job.** The decoded `ENV_FILE` has its `DATABASE_URL`, `DIRECT_URL` and `SHADOW_DATABASE_URL` lines removed, and the container's URLs are appended. The repository secrets `DATABASE_URL` and `DIRECT_URL` remain in use by `db-live-drift.yml`, `race-condition-tests.yml` and `db-migrate.yml`, which are unchanged.
4. **No reference data is loaded.** A prerendered page that finds no row uses its fallback (`readActiveFeeSchedule` returns the fallback rates; `ensurePlatformCancellationPolicy` creates the platform policy on first use), so the empty history is enough to prove every table and column the pages name. Loading the TDS rates or the platform fee schedule would add time and prove nothing more.
5. **The storage URL is overridden the same way, when its secret is set.** After the container's URLs, the `Load environment` step appends `NEXT_PUBLIC_SUPABASE_URL` from the repository secret of that name, and skips it when the secret is empty, so the job passes before the secret exists. `ENV_FILE` still held the URL of the deleted project, and the landing page's image listing logged `ENOTFOUND` against it. The listing is fail-open (`fetchImagesFromSupabaseStorage` returns an empty list and the section shows its placeholder), so the log line is noise rather than a failure. No service-role key is added: the listing needs one, `ENV_FILE`'s copy is rejected by the development project, and the empty fallback is the intended result. Whether CI holds a service key is the owner's call. The anon key is not overridden because no code reads it.
6. **Netlify's deploy builds are unchanged.** They prerender against the development or production project, behind `scripts/ci/migrate-gate.ts --build`, because their pages are the ones visitors are served.

## Consequences

- A migration and the code that reads it pass the release Build job in one pull request, before either is merged.
- The Build job adds a container start, a `migrate deploy` and an engine cache restore, about ten seconds on a run of several minutes; the container pull overlaps nothing but the install runs while it initialises.
- A page that works only with data in a table (a `notFound()` on an empty list, say) is not exercised by this build. The Netlify deploy preview, which prerenders against the development project, still sees real rows.

## Deprecated & Superseded Approaches

- **The Build job read the development database through `secrets.DATABASE_URL` and `secrets.DIRECT_URL`**, appended after the decoded `ENV_FILE` so `dotenv` kept the last value. It tied the build to the migration order and put a hosted credential in a job that only needs to compile; it is removed.
- **The `checks` job inlined the container steps.** The two copies would have drifted, so both now call the composite action.
