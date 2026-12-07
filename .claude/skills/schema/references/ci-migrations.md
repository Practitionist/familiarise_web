# Running migrations from CI

Three pieces keep a migration history safe from the pull request to the live
database. All three are on `dev` and **inert until the cutover**: each one
checks for `prisma/migrations/migration_lock.toml`, which does not exist until
the baseline lands. The decision record is
`docs/decisions/2026-12-08-migration-cutover-tooling.md`.

| Piece                                | Runs                                              | Today                                         |
| ------------------------------------ | ------------------------------------------------- | --------------------------------------------- |
| `scripts/ci/check-migrations.ts`     | CI's database job, on every run that sets `db`    | Prints "inert" and exits 0                    |
| `scripts/ci/migrate-gate.ts --build` | The Netlify build command, before `npm run build` | Never started: the shell guard is false       |
| `.github/workflows/db-migrate.yml`   | `workflow_dispatch` only, from `dev` only         | Refuses at its first step, before any install |

## 1. The history gate (pull request time)

`scripts/ci/check-migrations.ts [<base-ref>]` fails the job when any of these
holds:

- **Shape.** A file is not `BEGIN; SET LOCAL lock_timeout = '3s'; … COMMIT;`.
  It also fails when a file opens a second transaction, or sets a session-level
  value (`SET`, `RESET`, `set_config(…, false)`). Prisma 7.10.1 commits each
  statement separately, so the wrapper is what makes a file atomic, and only
  inside it does `SET LOCAL` take effect. A file with a `CONCURRENTLY`
  statement holds only that statement, unwrapped.
- **Destructive DDL outside a `_contract` folder.** This covers `DROP` (unless
  the same file creates the same name again), `RENAME`, a column type change,
  `SET NOT NULL`, `ADD COLUMN … NOT NULL` with no default, `TRUNCATE`, and
  dynamic SQL in a `DO` block. A reviewed exception goes in
  `scripts/ci/migration-ddl-exceptions.json` (`migration`, `statement`,
  `reason`). An exception that matches nothing fails the check.
- **An unpinned trigger function.** This is a `CREATE FUNCTION … RETURNS
trigger` without `SET search_path`.
- **History against the base.** A new folder sorts before the base's newest
  folder, or a folder the base already has is edited or deleted.
  `migrate status` notices neither.
- **History against the schema.** `migrate diff --from-migrations
prisma/migrations --to-schema prisma/schema.prisma` proposes anything other
  than dropping a `NULLS NOT DISTINCT` unique index the history keeps (the
  schema cannot declare those). This runs on `SHADOW_DATABASE_URL`, which must
  be a localhost container: `prisma.config.ts` passes it as the shadow
  database, and every diff wipes it.

The gate cannot see a tightened `CHECK` predicate or a tightened guard function
body, because both are re-created under the same name. Review reads those.

## 2. The build check (deploy time)

`netlify.toml`'s build command runs `scripts/ci/migrate-gate.ts --build` once
the lock file exists. It runs a read-only `prisma migrate status`. That command
exits 1 for "pending", "failed" and "unreachable" alike, so the gate reads the
output:

- **Refuses the build** on any pending migration, a failed one, an engine
  error, or output it does not recognise.
- **Passes** only on "Database schema is up to date!".

The strings were pinned on Prisma 7.10.1 in the rehearsal and are in
`__tests__/db/migration-gates.test.ts`. Re-pin them on a Prisma bump.

Prisma prints "Following migration have not yet been applied:" for one folder
and "migrations" for several, and "Following migration have failed:" for a
failure.

The check needs `DIRECT_URL` in the build environment of every Netlify context;
without it the placeholder URL fails with `P1001`, which refuses the build.
Only Netlify runs it. Another host that serves traffic needs the same check.

## 3. The migration workflow

`db-migrate.yml`:

- runs on `workflow_dispatch` from `dev`;
- has one concurrency group with `cancel-in-progress: false`;
- has `timeout-minutes: 15` and `contents: read`;
- never retries on its own.

Its steps, in order:

1. Refuse unless `prisma/migrations/migration_lock.toml` exists and
   `DIRECT_URL` is set. This runs before anything is installed.
2. `npm ci --ignore-scripts`, so no install script runs with the database
   secret in the environment, then `prisma generate`.
3. `migrate-gate.ts` (deploy mode). Only a pending-only history proceeds. A
   pending `_contract` folder proceeds only when the `migration` input names
   every pending `_contract` folder (comma-separated), because `migrate deploy`
   applies everything pending; an empty input applies expand migrations only.
4. `prisma migrate deploy`.
5. `prisma migrate status`, which must now exit 0.
6. `scripts/ci/check-db-sidecars.ts`. It checks the declared objects and the UTC
   session, database and role zones.
7. A `POST` to `NETLIFY_BUILD_HOOK_URL`, the hook of the branch whose site
   reads the migrated database. A build that started before the
   migration was refused by the build check, so this hook starts it again
   against the migrated database.
8. On failure, `scripts/ci/notify-ops-failure.sh "db-migrate"`.

The URL is the Supabase **session pooler** on port 5432, because GitHub-hosted
runners are IPv4-only (`supabase.md`).

## Ordering, end to end

```mermaid
sequenceDiagram
  participant PR as Pull request
  participant CI as CI db job
  participant Dev as dev branch
  participant N as Netlify build
  participant W as db-migrate.yml
  participant DB as Database
  PR->>CI: check-migrations.ts (shape, DDL classes, search_path, history, diff)
  PR->>Dev: merge
  Dev->>N: build starts
  N->>DB: migrate status (read-only)
  DB-->>N: pending
  N-->>N: build refused
  Dev->>W: workflow_dispatch (owner)
  W->>DB: migrate-gate, migrate deploy, migrate status, check-db-sidecars
  W->>N: build hook
  N->>DB: migrate status: up to date
  N-->>N: npm run build
```

## Approval: environments with required reviewers

The repository is public, so GitHub's required reviewers and deployment-branch
rules are available on the Free plan
([deployments and environments](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments)).

**Recommended, before the cutover PR.** Create one environment per database,
each with the owner as required reviewer and the same two secret names:

| Environment           | Deploys from | `DIRECT_URL`                     | `NETLIFY_BUILD_HOOK_URL` |
| --------------------- | ------------ | -------------------------------- | ------------------------ |
| `database-dev`        | `dev`        | the development project's pooler | the build hook of `dev`  |
| `database-production` | `prod`       | the production project's pooler  | the build hook of `prod` |

The job then names the environment of the branch it runs on, so a production
migration fires the production rebuild and a development migration the
development one. A dispatch from any other branch gets no secret, and each run
waits for approval. The cutover PR wires this, together with the job's branch
rule, which allows only `dev` today.

The workflow does not reference it yet, because GitHub creates an unprotected
environment on first use. Until then, the dispatch input naming a `_contract`
folder is the approval. Dispatching needs write access to the repository.

## One database serves dev and prod, until the split

While one project serves both, a migration applied from `dev` reaches
production immediately. So:

- Only **expand** migrations run without a typed contract name.
- A **contract** migration runs only after the release that stopped using the
  object is live and drained (`expand-contract.md`).

After the split (`docs/deployment/db-split-plan.md`), production is the new,
empty project built with `migrate deploy`, and the workflow's secrets and
trigger are revisited in the cutover PR.

## On failure

Do not retry automatically: re-running a half-applied migration can make it
worse. Because every wrapped file is one transaction, a failed file leaves nothing
behind. The recovery is in `runbook-cutover.md`, "When a migration fails".

The exception is a lone `CREATE INDEX CONCURRENTLY` file, which runs outside a
transaction. A failed concurrent build leaves an `INVALID` index, and a unique one
still rejects conflicting writes. Inspect it (`\d+` on the table, or
`pg_index.indisvalid`), drop it with `DROP INDEX CONCURRENTLY`, then resolve and
retry.

## Sources

- [Deployments and environments](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments): required reviewers on public repositories on every plan.
- [Concurrency](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency).
- [Prisma CLI reference (v7)](https://www.prisma.io/docs/orm/v7/reference/prisma-cli-reference): `migrate status` exit codes.
- [Patching and hotfixing (v7)](https://www.prisma.io/docs/orm/v7/prisma-migrate/workflows/patching-and-hotfixing).
- [Netlify build hooks](https://docs.netlify.com/build/configure-builds/build-hooks/).

## Deprecated & Superseded Approaches

- **pgfence on the pending folders.** Replaced by the repository's own DDL
  classification. That needs no third-party analyser in the job holding the
  database secret, and its exceptions live in a reviewed file rather than inline
  ignores.
- **The folder name as the only contract gate.** A wrapped `DROP COLUMN` in an
  ordinary folder passed it. The DDL classes above close that gap.
- **"Migrate first, then let Netlify publish on its own."** Two independent
  workflows gave no ordering. The build check plus the build hook does.
