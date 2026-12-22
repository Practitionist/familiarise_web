# Running migrations from CI: this repository's wiring

The generic recipe (expand and contract, the `_contract` suffix, the gate rules,
the preview policy, the workflow shape, approval environments) is
`migration-tooling-framework.md`. This file says where each piece lives here,
and what is specific to Netlify, Supabase and this repository. The decisions are
in `docs/decisions/2026-12-08-migration-cutover-tooling.md`.

Every piece below is live: `prisma/migrations/migration_lock.toml` exists on
every branch since the cutover (11 and 12 December 2026). The build check and
the migrate workflow refuse a checkout without it, in every context. The
history gate (`check-migrations.ts`) still prints "inert" and exits 0 when
`prisma/migrations` is absent.

| Piece                   | File                                                                                                                                                              |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The history gate        | `scripts/ci/check-migrations.ts`, run by `ci.yaml`'s first `db-tests` shard                                                                                       |
| The object check        | `scripts/ci/check-db-sidecars.ts`, run by `ci.yaml` and `db-migrate.yml`                                                                                          |
| The lock-risk lint      | Squawk with `.squawk.toml`, run by `ci.yaml` on pull requests                                                                                                     |
| Reviewed DDL exceptions | `scripts/ci/migration-ddl-exceptions.json`                                                                                                                        |
| The CI build database   | `.github/actions/postgres-17/action.yml`, started by the `db-tests` and `build` jobs of `ci.yaml`                                                                 |
| The build check         | `scripts/ci/migrate-gate.ts --build`, from `netlify.toml`'s build command                                                                                         |
| The migration workflow  | `.github/workflows/db-migrate.yml`; `scripts/ci/pending-contracts.ts` ends a push run while a `_contract` folder is pending                                       |
| Local migrations        | `npm run db:migrate:dev` (`scripts/dev/migrate-dev.ts`), localhost only                                                                                           |
| Tests                   | `__tests__/db/migration-gates.test.ts`, `__tests__/db/pending-contracts.test.ts`, `__tests__/db/squawk.test.ts`, `__tests__/db/migration-history-objects.test.ts` |

## The history gate here

- `ci.yaml` runs `check-migrations.ts <base>` in the first `db-tests` shard whenever the
  `db` path filter is set. The base is `origin/<base branch>` on a pull request,
  the previous tip on a push, and `origin/dev` on a manual run.
- Without a base the script cannot see that an applied migration was edited or
  deleted, so when `CI` is set and migrations exist it fails. Deleting the whole
  `prisma/migrations` folder fails too, because the base still has it.
- Outside a `_contract` folder the script refuses the destructive DDL listed in
  `migration-tooling-framework.md`, section 2, a `DELETE` or `UPDATE` with no
  `WHERE` of its own (a CTE or a `DO` body counts), a `MERGE` with a `DELETE` or
  `UPDATE` action whatever its conditions, a `GRANT` to `anon`,
  `authenticated` or `PUBLIC`, `DISABLE TRIGGER`,
  `DISABLE ROW LEVEL SECURITY`, `ENABLE REPLICA TRIGGER` or `RULE`, and
  `SET session_replication_role`, which stops ordinary triggers from firing. A
  `WHERE` in a subquery or another CTE does not count, and neither does one in
  a comment or a string.
- The shadow database is `migrations_shadow` in the same throwaway `postgres:17`
  container; `prisma.config.ts` passes `SHADOW_DATABASE_URL` as Prisma's
  `shadowDatabaseUrl` only when it is set. The diff **wipes** that database, so
  the script refuses any shadow URL that is not a database of that exact name on
  localhost, and refuses when `DATABASE_URL` or `DIRECT_URL` names
  `migrations_shadow`. `scripts/dev/db-tier-local.sh` creates one in its own
  container and runs the gate before the tests.
- The schema-inexpressible objects it ignores in the diff are the
  `NULLS NOT DISTINCT` unique indexes the history creates and keeps.
- git is resolved from a fixed path (`scripts/ci/git-bin.ts`), and every ref
  reaches it after `--end-of-options`.

## The lock-risk lint (Squawk)

[Squawk](https://squawkhq.com/docs/rules) reads each statement and refuses the
ones that hold a lock while they scan or rewrite a table: a plain
`CREATE INDEX`, a `CHECK` or foreign key added without `NOT VALID`, a unique
constraint added without an index, `SET NOT NULL`, a column with a volatile
default, a column type change.

- **When it runs.** Only on a pull request, and only on the
  `prisma/migrations/*/migration.sql` files that pull request adds or changes.
  With none, the step prints so and exits 0.
- **Which version.** `squawk-cli` is a development dependency pinned to an exact
  version. Its binary is a per-platform npm package, so `npm ci --ignore-scripts`
  installs it and the lockfile's checksum covers it.
- **Which rules.** `.squawk.toml` gives every excluded rule a reason. The rules
  `check-migrations.ts` owns are excluded, because Squawk does not know about
  `_contract` folders or same-file replacements. The `0_baseline*` folders are
  exempt: they build an empty database.
- **An exception.** Put `-- squawk-ignore <rule>` on the line above the statement
  with a second comment that gives the reason, for example that the table is tiny.
  It is reviewed with the file. It must be there before the file is applied,
  because an applied file cannot be edited.
- **What it cannot see.** Squawk does not read `DO` bodies, so a plain
  `CREATE INDEX` or a full-scan `CHECK` inside one passes. Write them as ordinary
  statements.

A constraint on a table that already has rows takes two migrations. The first
adds it without reading the table:

```sql
BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE "Payment" ADD CONSTRAINT "payment_amount_valid" CHECK ("amountPaise" >= 0) NOT VALID;
COMMIT;
```

The second validates it, which reads the table while writes continue:

```sql
BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE "Payment" VALIDATE CONSTRAINT "payment_amount_valid";
COMMIT;
```

Both statements in one file hold the first one's lock through the scan, so Squawk
refuses that too. An index goes in a file of its own, unwrapped:

```sql
CREATE INDEX CONCURRENTLY "Payment_createdAt_idx" ON "Payment" ("createdAt");
```

Do not add `IF NOT EXISTS`: after a failed run it would keep the invalid index.

## The release build's database in CI

The `build` job of `ci.yaml` runs for a release pull request into `prod` and for any dispatched run; a pull request into `dev` gets no such build. It runs `next build`, which prerenders pages that query the database, and it reads no hosted database. For those runs, a migration and the code that reads it are built together before either is merged.

**Keep these steps of the `build` job, in this order, and change them only together:**

1. `Start Postgres 17` and `Wait for Postgres`: both call the composite action `.github/actions/postgres-17` (phases `start` and `wait`), the same throwaway `postgres:17` container the `db-tests` job uses. Never replace it with a `services:` block, because one registry's anonymous pull quota fails the job.
2. `Build the database from the migration history`: runs `prisma migrate deploy` from the pull request's own migrations, with `DATABASE_URL` and `DIRECT_URL` set in the step to the container (`localhost:5432/ci`), and sets the database time zone to UTC.
3. `Load environment`: writes `.env` from `secrets.ENV_FILE` with every `DATABASE_URL`, `DIRECT_URL` and `SHADOW_DATABASE_URL` line removed (`grep -Ev`), then appends the container's two URLs. Dotenv keeps the last value, so the appended pair must stay after the filtered file.
4. In the same step, when the repository secret `NEXT_PUBLIC_SUPABASE_URL` is set, appends it as `NEXT_PUBLIC_SUPABASE_URL` after the filtered file, so it overrides the stale project URL that `ENV_FILE` may still hold. An unset secret appends nothing. The prerendered landing page lists images from the `assets` bucket; a missing or unreachable bucket only logs `Error listing images from Supabase bucket` and the page falls back to its placeholder, so the build does not fail either way, but the log line shows which project the build reached. The build reads no storage key of its own: `SUPABASE_SERVICE_ROLE_KEY` stays whatever `ENV_FILE` holds, and putting a service key in CI is an owner decision. No code reads the anon key, so the job does not override it.

**Never put a hosted database URL in the `build` job.** Do not reference `secrets.DATABASE_URL` or `secrets.DIRECT_URL` there, do not paste a Supabase URL into a step, and do not move the `Load environment` step before `Build the database from the migration history`. Those secrets belong to `db-live-drift.yml`, `race-condition-tests.yml` and `db-migrate.yml`, and a `build` job that read them would prerender against the dev project and fail on every pull request that adds a column. A new step that needs a database in this job uses the container's URLs.

**Verify the wiring** from the repository root after any edit to `ci.yaml`. Both commands must print nothing:

```bash
awk '/^  build:/,/^  test-and-build:/' .github/workflows/ci.yaml | grep -nE 'secrets\.(DATABASE_URL|DIRECT_URL)'
awk '/^  build:/,/^  test-and-build:/' .github/workflows/ci.yaml | grep -nE 'postgres(ql)?://' | grep -v 'localhost:5432/ci'
```

The first finds a repository database secret in the job; the second finds a connection string that is not the container's. No test pins this wiring, so these two commands, and a green `Build` job in a dispatched run, are the check.

The container holds only the history, so a prerendered page reads zero rows or its fallback (`readActiveFeeSchedule`, `ensurePlatformCancellationPolicy`). That proves the tables and columns that the prerendered queries reach. A page that works only when a table has rows (a `notFound()` on an empty list, say) is not exercised, and the decision record lists what stays untested. Netlify's own builds still prerender against dev or prod behind the build check below. The decision is `docs/decisions/2026-12-12-ci-build-on-a-throwaway-database.md`.

## The build check on Netlify

`netlify.toml`:

```toml
command = "node_modules/.bin/tsx scripts/ci/migrate-gate.ts --build && npm run build"
```

The gate runs on every build and refuses, in every context, a checkout without
`prisma/migrations/migration_lock.toml`. It reads Netlify's `CONTEXT`:

| `CONTEXT`        | Builds from                | Pending or failed migration    |
| ---------------- | -------------------------- | ------------------------------ |
| `production`     | `prod`                     | Refuse                         |
| `branch-deploy`  | `dev` (and other branches) | Refuse                         |
| `deploy-preview` | a pull request             | Warn with a banner, then build |
| anything else    | —                          | Refuse                         |

First it refuses, in every context, a build whose `DATABASE_URL` (what the app
reads) and `DIRECT_URL` (what the gate reads) name different projects or
databases. Then it runs `prisma migrate status` against `DIRECT_URL`, so `DIRECT_URL` must be
set in the build environment of every Netlify context: production points at the
production project, the others at the development project. Without it the build
is refused.

Only Netlify runs the check. The Docker image (`Dockerfile`) and any other host
that serves traffic need the same step before they serve production.

The strings it reads were pinned on Prisma 7.10.1: "Following migration have
not yet been applied:" for one folder and "migrations" for several, "Following
migration have failed:", and "Database schema is up to date!". Re-pin them on a
Prisma bump.

## The workflow here

A push to `dev` or `prod` that changes `prisma/migrations/**` starts
`db-migrate.yml`; `workflow_dispatch` starts it by hand, with an optional
`migration` input naming every pending `_contract` folder. Either way the
`migrate` job runs in the branch's environment and waits there for the owner's
approval:

| Branch | Environment           | `DIRECT_URL`                                        | `NETLIFY_BUILD_HOOK_URL` | `DATABASE_PROJECT_REF` (variable) |
| ------ | --------------------- | --------------------------------------------------- | ------------------------ | --------------------------------- |
| `prod` | `database-production` | the production project's session pooler, port 5432  | the `prod` build hook    | the production project ref        |
| `dev`  | `database-dev`        | the development project's session pooler, port 5432 | the `dev` build hook     | the development project ref       |

- Both environments exist, with the owner as required reviewer and a
  deployment-branch rule for the one branch. `database-dev` names
  `familiarise-dev` and `database-production` names `familiarise-prod`; when a
  project is recreated, its environment's `DIRECT_URL` and
  `DATABASE_PROJECT_REF` move with it (`docs/prisma/09-cutover-lessons.md`,
  lesson 13).
- The URL is the Supabase **session pooler**, because GitHub-hosted runners are
  IPv4-only and DDL needs session mode (`supabase.md`). Its user is
  `postgres.<project ref>`. `scripts/ci/database-target.ts` parses the URL and
  refuses the run unless that project equals `DATABASE_PROJECT_REF` exactly and
  the database is `postgres`; a ref elsewhere in the URL, such as the password,
  does not count. Never set `DATABASE_PROJECT_REF` at the repository level.
- Before the gate, the job runs `check-migrations.ts <base> --files-only`, which
  compares the history with the commit this branch last migrated from. The
  preflight job finds that commit as the head of the last successful
  `db-migrate.yml` run on the branch; the first run compares with the previous
  commit. `--files-only` skips the schema diff, which needs a shadow database.
- The gate also reads the target database and refuses one that holds tables but
  no migration history (a `db push` database, or the wrong one), where
  `migrate deploy` would stop with `P3005`. An empty database passes.
- The repository-level `DATABASE_URL` and `DIRECT_URL` secrets name
  `familiarise-dev`, for CI and the daily drift check. An environment secret
  falls back to a repository secret of the same name, so the project-ref check
  above is what stops a production run from reaching the dev project.
- After `migrate deploy`, `scripts/ci/check-db-sidecars.ts` asserts the
  declared objects and the UTC session, database and role zones.

### What a merge starts, and what waits

- **One run applies everything pending at its commit.** Each run checks out the
  commit it was started for (`github.sha`) and `migrate deploy` applies every
  folder that commit holds and the database lacks.
- **Several merges before an approval.** The concurrency group is
  `db-migrate-<branch>` with `cancel-in-progress: false`. The first run takes
  the group and waits for approval; the next queues behind it as pending; a
  third cancels the pending second. Approving the first applies its folders;
  the third then starts, and its preflight reads every folder added since the
  last migrated commit, the second's included. With no contract among them it
  waits, and on approval applies the second's folders and its own. Every folder
  is applied once, by whichever approved run first holds it. A rejected
  approval fails that run and applies nothing; the next run covers it.
- **A `_contract` folder added since the last migrated commit.** The preflight
  job (no environment, no database secret, `contents: read` and `actions: read`)
  runs `scripts/ci/pending-contracts.ts` from the base below to `github.sha`.
  That range covers every push since the last run that migrated, so it finds a
  contract this push added, one an earlier push added whose run GitHub cancelled
  in the queue, and one still waiting for its named run when an ordinary folder
  merges after it. On a hit it writes a notice naming the folders and the
  `migration` input to start the run with, and the `migrate` job is skipped, so
  no approval is requested and nothing pages. The run ends green. The ordinary
  folders wait for the hand-started run, which applies them too. A contract a
  named run applied is behind the base, so it is not found again.
- **When the base cannot be used.** If the base is `HEAD^1` (no run has migrated yet: none of the newest 30
  successful runs has a successful `migrate` job), not a commit in the checkout, or not an ancestor of the pushed
  commit, the range falls back to the pushed commit's first parent, and the
  notice asks for any other pending `_contract` folder. A contract the fallback
  misses reaches the gate, which refuses it after approval, naming the pending
  folders and the input to start the run with; that failure notifies ops.
- **While a contract is pending.** Every run without its name is refused by the
  gate, and every `production` and `branch-deploy` build on that database is
  refused by the build check, ordinary folders merged after it included. Merge a
  `_contract` pull request only when the owner is ready to start the named run.
- **The base.** The applied-history check compares with the head of the newest
  successful run on the branch whose `migrate` job succeeded, or `HEAD^1` when
  there is none; a run that ended for a pending contract succeeds without
  migrating, so it is skipped. The contract check above reads from the same
  commit.
- **While a run waits, each site keeps its previous build.** The branch build
  that the merge started is refused by its own migrate-status check, so
  `dev.familiarisenow.com` or production keeps serving the build before the
  merge until the run fires the build hook. An ordinary migration that adds a
  constraint can make the database refuse that old build's writes between the
  run and the rebuild, which is a few minutes; keep such a change compatible
  with the code already live, as `expand-contract.md` requires.
- **A run is started by hand** to retry a failed or rejected run once its cause
  is fixed, to apply a `_contract` folder, or when a push did not start one: a
  push made with a workflow's `GITHUB_TOKEN` starts no workflow, and a path
  filter reads only the first 300 changed files of a push.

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
- [Deploying database changes with Prisma Migrate](https://www.prisma.io/docs/orm/prisma-client/deployment/deploy-database-changes-with-prisma-migrate): `migrate deploy` from CI, never from a build.
- [Supabase: managing environments](https://supabase.com/docs/guides/deployment/managing-environments): migrations applied per project from CI when a branch merges.
- [Control the concurrency of workflows and jobs](https://docs.github.com/en/actions/writing-workflows/choosing-what-your-workflow-does/control-the-concurrency-of-workflows-and-jobs): one running and one pending run per group.
- [Prisma CLI reference (v7)](https://www.prisma.io/docs/orm/v7/reference/prisma-cli-reference): `migrate status` exit codes.
- [Patching and hotfixing (v7)](https://www.prisma.io/docs/orm/v7/prisma-migrate/workflows/patching-and-hotfixing).
- [Netlify build hooks](https://docs.netlify.com/build/configure-builds/build-hooks/) and [build environment variables](https://docs.netlify.com/build/configure-builds/environment-variables/) (`CONTEXT`).

## Deprecated & Superseded Approaches

- **pgfence on the pending folders.** Replaced by the repository's own DDL
  classification for compatibility and by Squawk for lock risk. Neither runs in
  the job that holds the database secret.
- **Searching the URL's text for the project ref.** A URL of another project
  with the ref in its password or a parameter passed.
- **Any localhost database as the shadow.** One server answers to several
  loopback names, so the diff could wipe the database being checked.
- **An optional base ref.** Without one the script skipped the applied-history
  check and passed.
- **The folder name as the only contract gate.** A wrapped `DROP COLUMN` in an
  ordinary folder passed it.
- **A push-triggered workflow with one database secret.** Replaced by one run
  per database environment, so a production migration rebuilds production.
- **Hand-started runs only.** Until 14 December 2026 the workflow had only
  `workflow_dispatch`: after each merge the owner opened Actions, picked the
  branch, started the run and then approved it. A push now starts it, and the
  approval is the one step left.
- **Refusing every preview.** A pull request's own migration is applied only
  after merge, so previews warn instead.
