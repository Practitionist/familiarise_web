# Running migrations from CI: this repository's wiring

The generic recipe (expand and contract, the `_contract` suffix, the gate rules,
the preview policy, the workflow shape, environments versus dispatch only) is
`migration-tooling-framework.md`. This file says where each piece lives here,
and what is specific to Netlify, Supabase and this repository. The decisions are
in `docs/decisions/2026-12-08-migration-cutover-tooling.md`.

Everything below switches on when `prisma/migrations/migration_lock.toml` exists.
It exists on the cutover branch and not yet on `dev`, so on `dev` each piece is
still **inert**, as the last column says.

| Piece                            | File                                                                      | On `dev`, until the cutover                            |
| -------------------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------ |
| The history gate                 | `scripts/ci/check-migrations.ts`, run by `ci.yaml`'s database job         | Prints "inert" and exits 0                             |
| Reviewed DDL exceptions          | `scripts/ci/migration-ddl-exceptions.json`                                | `[]`                                                   |
| The build check                  | `scripts/ci/migrate-gate.ts --build`, from `netlify.toml`'s build command | Never started: the shell guard is false                |
| The migration workflow           | `.github/workflows/db-migrate.yml`                                        | Its preflight job refuses before anything is installed |
| Tests (gate, statuses, contexts) | `__tests__/db/migration-gates.test.ts`                                    | Run in the unit suite                                  |

## The history gate here

- `ci.yaml` runs `check-migrations.ts <base>` in the `checks` job whenever the
  `db` path filter is set. The base is `origin/<base branch>` on a pull request,
  the previous tip on a push, and `origin/dev` on a manual run.
- The shadow database is `ci_shadow` in the same throwaway `postgres:17`
  container; `prisma.config.ts` passes `SHADOW_DATABASE_URL` as Prisma's
  `shadowDatabaseUrl` only when it is set, and the script refuses any shadow URL
  that is not localhost.
- The schema-inexpressible objects it ignores in the diff are the
  `NULLS NOT DISTINCT` unique indexes the history creates and keeps.
- git is resolved from a fixed path (`scripts/ci/git-bin.ts`), and every ref
  reaches it after `--end-of-options`.

Run today's `prisma/sql` through the gate, each file wrapped, and it reports
exactly what the baseline pull request must fix: 19 trigger functions without a
pinned `search_path`, and 3 drops of retired objects that a fresh history omits.

## The build check on Netlify

`netlify.toml`:

```toml
command = "if [ -f prisma/migrations/migration_lock.toml ]; then node_modules/.bin/tsx scripts/ci/migrate-gate.ts --build; fi && npm run build"
```

The gate reads Netlify's `CONTEXT`:

| `CONTEXT`        | Builds from                | Pending or failed migration    |
| ---------------- | -------------------------- | ------------------------------ |
| `production`     | `prod`                     | Refuse                         |
| `branch-deploy`  | `dev` (and other branches) | Refuse                         |
| `deploy-preview` | a pull request             | Warn with a banner, then build |
| anything else    | —                          | Refuse                         |

It runs `prisma migrate status` against `DIRECT_URL`, so `DIRECT_URL` must be
set in the build environment of every Netlify context: production points at the
production project, the others at the development project. Without it the
placeholder URL in `prisma.config.ts` fails with `P1001`, which refuses the
build (and warns on a preview).

Only Netlify runs the check. The Docker image (`Dockerfile`) and any other host
that serves traffic need the same step before the cutover.

The strings it reads were pinned on Prisma 7.10.1: "Following migration have
not yet been applied:" for one folder and "migrations" for several, "Following
migration have failed:", and "Database schema is up to date!". Re-pin them on a
Prisma bump.

## The workflow here

`db-migrate.yml` runs by `workflow_dispatch` only:

| Branch | Environment           | `DIRECT_URL`                                        | `NETLIFY_BUILD_HOOK_URL` | `DATABASE_PROJECT_REF` (variable) |
| ------ | --------------------- | --------------------------------------------------- | ------------------------ | --------------------------------- |
| `prod` | `database-production` | the production project's session pooler, port 5432  | the `prod` build hook    | the production project ref        |
| `dev`  | `database-dev`        | the development project's session pooler, port 5432 | the `dev` build hook     | the development project ref       |

- The owner creates both environments on cutover day, with the owner as
  required reviewer and a deployment-branch rule for the one branch. Until then
  the preflight job refuses, so GitHub never creates them unprotected.
- The URL is the Supabase **session pooler**, because GitHub-hosted runners are
  IPv4-only and DDL needs session mode (`supabase.md`). Its user is
  `postgres.<project ref>`, which is what the `DATABASE_PROJECT_REF` check
  matches. Never set `DATABASE_PROJECT_REF` at the repository level.
- The repository-level `DIRECT_URL` secret today points at the shared project,
  which becomes development. The check above is what stops a production run
  from falling back to it.
- After `migrate deploy`, `scripts/ci/check-db-sidecars.ts` asserts the
  declared objects and the UTC session, database and role zones.

## On failure

A wrapped file that fails leaves nothing behind, Prisma records it as failed,
and every later deploy stops with `P3009` until
`npx prisma migrate resolve --rolled-back <name>`. A lone
`CREATE INDEX CONCURRENTLY` file is the exception: inspect the index
(`pg_index.indisvalid`), drop an invalid one with `DROP INDEX CONCURRENTLY`,
then resolve and retry. The full procedure is in `runbook-cutover.md`, "When a
migration fails".

## Sources

- [Deployments and environments](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments): required reviewers on public repositories on every plan.
- [Prisma CLI reference (v7)](https://www.prisma.io/docs/orm/v7/reference/prisma-cli-reference): `migrate status` exit codes.
- [Patching and hotfixing (v7)](https://www.prisma.io/docs/orm/v7/prisma-migrate/workflows/patching-and-hotfixing).
- [Netlify build hooks](https://docs.netlify.com/build/configure-builds/build-hooks/) and [build environment variables](https://docs.netlify.com/build/configure-builds/environment-variables/) (`CONTEXT`).

## Deprecated & Superseded Approaches

- **pgfence on the pending folders.** Replaced by the repository's own DDL
  classification, which needs no third-party analyser in the job holding the
  database secret and keeps exceptions in a reviewed file.
- **The folder name as the only contract gate.** A wrapped `DROP COLUMN` in an
  ordinary folder passed it.
- **A push-triggered workflow with one database secret.** Replaced by dispatch
  per database environment, so a production migration rebuilds production.
- **Refusing every preview.** A pull request's own migration is applied only
  after merge, so previews warn instead.
