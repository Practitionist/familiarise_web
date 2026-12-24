# Prisma and database schema documentation

This directory holds everything about the database schema: the general reference
for Prisma Migrate, how a schema change ships in this repository, the record of
the December 2026 cutover from `db push` to versioned migrations, and the
model-by-model map of the schema itself.

Start here rather than in an individual file, because which document applies
depends on whether you are reasoning generally or working in this repository.

The numeric prefixes are reading order, following the convention used elsewhere
under `docs/`. They run from orientation through general reference to the
launch plan, the per-change specification of the baseline, the sidecar plan, the rehearsals, what the cutover taught us, and how a schema pull request is checked before it merges.

| Document                                    | What it is                                                                                                                                                                                                                                                                                                                                                                                 | Read it when                                                                                                                                  |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `00-schema-map.md`                          | Twenty-four domain diagrams of the Prisma schema, plus the enum reference table.                                                                                                                                                                                                                                                                                                           | Orienting in an unfamiliar part of the schema, or tracing how two models relate.                                                              |
| `01-migrations-guide.md`                    | The general-purpose reference for Prisma Migrate — every command, safe and dangerous operations, expand and contract, drift, rollback, troubleshooting. Written against a fictional schema so it stays portable.                                                                                                                                                                           | You need to know what a Prisma command does, or how a class of change is handled in general.                                                  |
| `02-schema-freeze-and-migration-cutover.md` | The pre-launch plan, kept as history: freeze the schema shape, baseline, fold the SQL sidecars into migrations, split dev from prod, and the freeze table the owner decided.                                                                                                                                                                                                               | You are asking why the baseline looks as it does, or why `db push` is banned.                                                                 |
| `03-baseline-changes-overview.md`           | The owner-accepted schema audit changes that land in the cutover baseline: decisions, live-data findings, corrections, rename interplay, delivery order and open calls.                                                                                                                                                                                                                    | You are planning or reviewing the baseline pull requests, or asking why a column is dropped, added or retyped.                                |
| `04-baseline-drops.md`                      | Every column, model, enum and enum value the baseline deletes, with writers, readers, live counts, the exact edit, the code change, the risk and the proof.                                                                                                                                                                                                                                | You are deleting or checking a column.                                                                                                        |
| `05-baseline-adds.md`                       | The new columns (organisation address, B2B invoice snapshot, typed wallet top-up order, penny-drop validation id) with the GST invoice requirements behind them.                                                                                                                                                                                                                           | You are adding or sizing those columns.                                                                                                       |
| `06-baseline-accepted-items.md`             | The accepted types, enums, nullability, keys, CHECKs, uniques, indexes and names, one entry each.                                                                                                                                                                                                                                                                                          | You are writing a baseline integrity, type or naming pull request.                                                                            |
| `07-sidecars-to-migrations-plan.md`         | Where each `prisma/sql` statement landed in the twelve migrations after `0_baseline`, and the rules they meet. Kept as history; the generator was deleted after the cutover.                                                                                                                                                                                                               | You are looking for the migration that owns a constraint or trigger.                                                                          |
| `08-cutover-rehearsals.md`                  | Rehearsals 3 to 8 on a throwaway local Postgres 17: the migration gate, a migration that fails halfway, dump and restore, the database tier, a booking refund and a payout, and Asia/Kolkata against UTC. What each proves, how to run it again, the result, and what is still unproven.                                                                                                   | You are running or repeating a rehearsal, recovering from a failed migration, or asking what the cutover has and has not been tested against. |
| `09-cutover-lessons.md`                     | The traps the cutover met that the plan did not predict: merge commits that close other pull requests, chained pull requests after a squash, migrating from the wrong folder, a seed that confirmed a shared host, Netlify and GitHub settings, Supabase and backup facts, and what a recreated project moves. Each says what happened, why, what to do instead and where the guard lives. | You are merging a chain of pull requests, building or seeding a Supabase project, or meeting a cutover failure that looks like success.       |
| `10-check-a-schema-pr-locally.md`           | How the owner checks a schema pull request's UI on a local Postgres 17 built from the pull request's own migrations, before it merges.                                                                                                                                                                                                                                                     | You are about to approve a pull request that adds a migration folder.                                                                         |
| `11-preview-branches-design.md`             | The design, with exact API calls, for Supabase preview branches per schema pull request at the Pro upgrade. Not built yet.                                                                                                                                                                                                                                                                 | You are planning the Pro upgrade, or asking what a preview branch would cost and how it is cleaned up.                                        |

## The one thing to know first

Every schema change is a migration folder in `prisma/migrations`, reviewed in
the pull request that needs it and applied by `.github/workflows/db-migrate.yml`
with the owner's approval: first to the dev project from `dev`, then to
production from `prod`. There are two Supabase projects. `familiarise-dev`
serves local `.env` files, deploy previews, the `dev` branch deploy and CI's
repository-level secrets; `familiarise-prod` serves production only. Both run
Postgres 17 in Mumbai, in UTC, with the Data API off. Nobody runs
`prisma db push`, and nothing replays hand-kept SQL: the constraints, triggers,
partial uniques, views and SQL functions Prisma's schema cannot express live in
the history too.

`01-migrations-guide.md` is the portable reference for Prisma Migrate, and it
now describes this repository's workflow in full. The repository's own wiring is
in `.claude/skills/schema/references/this-repo.md` and `ci-migrations.md`.

Agents read either project freely through the Supabase MCP, batching several
reads into one `execute_sql` call. On familiarise-dev, data writes (`INSERT`,
`UPDATE`, `DELETE`, `MERGE`) run without a prompt too. Every other write, and
every DDL statement, needs the owner's approval in the session: the
`.claude/hooks/supabase-sql-gate.ts` hook reads the call's `project_id`, lets a
provably read-only batch through anywhere and a data-only batch through on
familiarise-dev, and prompts, naming the statement type, for anything else (a
missing or unknown `project_id` counts as production; in bypass-permissions mode
the hook blocks the call until the owner leaves that mode). MCP DDL is only for an owner-approved emergency, written as a
migration in the same pull request. The shared `.mcp.json.example` entry stays
`--read-only` and project-scoped. Rules: `prisma/AGENTS.md`; decision:
[Supabase MCP SQL approval hook](../decisions/2026-11-07-supabase-mcp-sql-approval-hook.md).

## How a schema change ships

1. **Write it against a local database.** Edit `prisma/schema.prisma`, then run
   `npm run db:migrate:dev -- --create-only --name <what>` with `DIRECT_URL`
   (and `DATABASE_URL`) pointing at a Postgres on your machine. The script,
   `scripts/dev/migrate-dev.ts`, refuses any URL that is not on this machine,
   because `prisma migrate dev` resets the database it reaches when it finds
   drift. Read the generated SQL, turn every `DROP` and `CREATE` pair that was
   meant to be a rename into a `RENAME`, add any constraint or trigger the change
   needs, and wrap the file as `BEGIN; SET LOCAL lock_timeout = '3s'; … COMMIT;`.
   Run `npm run db:migrate:dev` again to apply it locally, then
   `npx prisma generate`.
2. **Classify it.** An expand migration only adds and ships with the code that
   uses it. A contract migration drops, renames or narrows; its folder ends
   `_contract`, and it merges only after every running copy of the code stopped
   using what it removes. A backfill is a batched script after the expand
   migration, never an `UPDATE` in it.
3. **Check its screen before it merges.** A migration and the code that uses it
   are one unit, and the migration is never applied to the dev project before
   the merge. The owner builds a local Postgres 17 from the pull request's own
   migrations with `npm run db:schema-pr-local`, seeds it, and runs `npm run dev`
   against it ([steps](10-check-a-schema-pr-locally.md); decision
   [2026-12-12](../decisions/2026-12-12-schema-pr-is-one-unit-checked-on-its-own-database.md)).
   When several schema pull requests are open, one merges at a time; the others
   merge `dev` in and rename their migration folder to a later timestamp if it
   now sorts before `dev`'s newest.
4. **CI checks it.** The database job builds a throwaway Postgres 17 from the
   whole history, runs `scripts/ci/check-db-sidecars.ts` (every object the
   history declares is present, and the time zone is UTC),
   `scripts/ci/check-migrations.ts` (transaction shape, destructive DDL only in a
   contract folder, pinned `search_path`, linear history, no applied migration
   edited, and the history-versus-schema diff on a shadow database), Squawk on
   the new file, and the database tier.
5. **The owner approves it.** The merge into `dev` starts `db-migrate.yml`,
   and, because `prisma/migrations` changed, the run waits in the `database-dev`
   environment until the owner approves it. It refuses a changed applied migration and an unnamed pending contract,
   applies every folder pending at its commit with `migrate deploy`, runs
   `migrate status` and the object check, and fires the `dev` build hook. Until
   it has run, the Netlify build check (`scripts/ci/migrate-gate.ts --build`)
   refuses the `dev` branch deploy, which keeps serving its previous build, and
   warns on previews, which read the dev project and so lack the new column
   until then. The release into `prod` starts it again, waiting in the
   `database-production` environment, against production. While a `_contract`
   folder added since the last migrated commit is pending, a merge-started run
   ends before approval with a notice naming it; the owner
   starts DB Migrate by hand on that branch with every pending `_contract` name
   in its `migration` input. If no migrated commit is found (none of the newest
   100 successful runs counts as one, or that commit is not an
   ancestor of the pushed one), the check covers only the pushed commit, and an
   earlier pending contract is refused by the gate after approval and needs the
   same named run. Until it runs, every build there is refused, so a
   contract pull request merges only when the owner is ready for that run.
6. **If it fails halfway,** follow "When a migration fails" in
   `.claude/skills/schema/references/runbook-cutover.md`: never re-run
   `migrate deploy` hoping it passes.

## The database time zone is UTC

Every database session must run in UTC. The Prisma driver adapter
(`@prisma/adapter-pg`) rewrites the offset of every `timestamptz` it reads to
`+00:00` (its `normalize_timestamptz`) and writes instants without an offset,
so on a session in another zone each instant moves by that zone's offset. On an
`Asia/Kolkata` session a webinar starting at 10:00 UTC is read as 15:30 UTC and
its sales cutoff and refund clock run 5.5 hours late, while a time the
application writes is stored 5.5 hours early.

Every instant column is `@db.Timestamptz(3)`, to the millisecond as a
JavaScript `Date` is, and the nine calendar days are `@db.Date`;
`__tests__/schema/datetime-columns.vt.test.ts` refuses any other `DateTime`. The
record, with the in-place conversion recipe, is
[`docs/decisions/2026-12-08-instants-timestamptz-3-calendar-days-date.md`](../decisions/2026-12-08-instants-timestamptz-3-calendar-days-date.md).

The database owner sets it once per project, before any traffic:
`ALTER DATABASE postgres SET timezone TO 'UTC'`. It is not a migration, because
it needs owner rights and must hold before the first session; CI and
`scripts/dev/db-tier-local.sh` run the same statement on their database `ci`
after `migrate deploy`. It reaches new backend sessions only. A backend that was open before the
statement keeps the zone it started with, and the transaction pooler keeps
backends open and hands them to later clients, so reconnecting or restarting
the application does not retire them: restart the pooler (or the project) from
the Supabase dashboard, or wait for its backends to recycle.

A pass of the check through the pooled URL is a sample: it reads the one
backend that query landed on, so it does not show that every backend has
recycled. Verify recycling separately. Take the cutoff after the statement has
committed (`SELECT now()` on a new connection once it has returned): a backend opened between the statement and the
commit started before the setting was visible, and a cutoff taken at the start
would miss it. Then confirm that no client backend on the database is older:
`SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND backend_type = 'client backend' AND backend_start < '<cutoff>'`
returns 0. Run it as a role that sees every backend's details, such as a
superuser or a member of `pg_read_all_stats`, or the role those backends log in
as (owning the database is not enough). Another
role still sees the rows of other roles' backends but with `backend_start` and
`backend_type` hidden, so the count reads 0 whatever is open. Only then does
the sampled pass stand for every pooled session. On a
new project, set it before any traffic so no older backend exists. A wiped project is not new: its pooler still holds backends from before the setting, so restart the pooler and check backend age (Part 7 of the go-live checklist) rather than trusting one `SHOW timezone`. The
check is `scripts/ci/check-db-sidecars.ts`, which fails unless the session's
zone and the database's own setting are both UTC and the connecting role sets
no other zone of its own, and names the fix for each.

`lib/prisma.ts` also asks for UTC in the connection's start-up options, which a
direct connection (local Postgres, CI) honours. The driver lets a URL's own
`options` replace the configured one, and where a key repeats it takes the last
value. So `utcPoolConfig` (`lib/db/utc-session.ts`) parses `DATABASE_URL` with
the driver's own parser and hands the pool a fixed allowlist of its fields,
never the URL: `host`, `port`, `user`, `password`, `database`, the SSL fields
(`ssl`, which the parser derives from `sslmode`, and `sslcert`, `sslkey`,
`sslrootcert`), `application_name` and `options`, with UTC put last in the
options. Every other key is dropped. Supabase's `pgbouncer=true` and
`connection_limit=1` were never read by the driver and still are not; a URL's
`statement_timeout`, `query_timeout` and the driver's other client settings,
which the driver used to take from the URL, now come from `lib/prisma.ts` only;
and a nested `connectionString`, `connection` or `stream` can no longer reach
the driver. It refuses to start when the options name another zone, or when
any of those fields holds a NUL byte, which the driver would treat as the end
of that start-up field and send the rest as another setting.

The threat model: `DATABASE_URL` is the owner's own configuration, like an API
key. A finding that needs a deliberately malformed value is a follow-up; a
documented Supabase URL that opens a non-UTC session is a blocking bug. The
primary guard is the database-level setting above (Supabase documents
`alter database postgres set timezone to …`), and the start-up option protects
direct connections. Supabase's transaction pooler
drops it, as read from Supavisor's source (not yet observed on a deploy), so the
database setting is what covers production. Code never runs
`SET TIME ZONE`: through the transaction pooler a session-level setting stays on
the shared server connection and leaks to other clients. The mechanism in full
is in `.claude/skills/schema/references/this-repo.md`, section "Session time
zone".

## Checking a database by hand

`npm run db:check` runs `scripts/ci/check-db-sidecars.ts`, the same check CI and
`db-migrate.yml` run after `migrate deploy`. It is read-only: it reads the
catalog and the time zone settings and writes nothing, so it is safe against
either project. It connects with `DATABASE_URL` from the shell or `.env`, so
`DATABASE_URL=<url> npm run db:check` checks any database. A pass prints
`check-db-sidecars: ok (<N> declared objects present — …; session and database time zone UTC)`
and exits 0. A failure prints `check-db-sidecars: FAILED — …` with one line per
missing object and the migration that declared it, or the time zone problem
and its fix, and exits 1. With no `DATABASE_URL` it prints a skip warning and
exits 0, so read the output. It proves what the migrations left; run
`npx prisma migrate status` beside it to see which migrations ran.

## Drift

`.github/workflows/db-live-drift.yml` runs daily against the dev project,
read-only. `scripts/ci/check-db-live-drift.ts` runs
`npx prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --script`
and fails on any planned statement other than the drop of a
`NULLS NOT DISTINCT` unique the history created, which the schema cannot
declare; the object check runs after it. A finding means something changed the
database outside the history, and the fix is a new migration. A failure that
can reach only Sentry is silently dropped when the error quota is exhausted, so
the workflow also notifies outside it; see
[the ingest canary](../observability/sentry/06-ingest-canary.md#the-scheduled-drift-check-needs-a-sink-outside-sentry).

A column the code selects but the database lacks fails every full-row read of
that model (a `P2022`), and nothing in `tsc` or the unit tests sees it. That is
why the build check refuses a production or branch-deploy build while a
migration is pending: the code and the database it reads move together.

## Related material

The portable doctrine behind all of this — the change catalog with lock classes,
the expand and contract playbooks, the deploy ordering rules — is the `/schema`
skill in `.claude/skills/schema/`. Its `references/this-repo.md` is the short
version of this page for an agent that is about to edit the schema.

Keeping the seed suite in sync with a schema change is covered by the
`/jobs` skill. The money invariants that the history's constraints and triggers
enforce, and why they cannot live in the Prisma schema, are covered by
`/finance`.

---

## Deprecated & Superseded Approaches

- **`npm run db:push` on one shared project (until 12 December 2026).** One
  Supabase project served dev, previews and production. The owner reconciled it
  to the schema with a preflight, `prisma db push`, a replay of `prisma/sql/*.sql`
  and an assertion that every sidecar object existed. It wrote no history,
  dropped whatever the schema omitted (three sidecar uniques on every push), and
  needed a reviewed allowlist of destructive statements for each push. The
  scripts, the preflight and its allowlist were deleted when the history took
  over; `prisma/sql/` is frozen until a follow-up pull request removes it.
- **A hand-started migration run after every merge (until 14 December 2026).**
  `db-migrate.yml` had only `workflow_dispatch`, so the owner started each run
  from the branch and then approved it. A push that changes `prisma/migrations`
  now starts it; the hand start remains for `_contract` folders and retries.
- **The live schema requirement check and the release schema gate.** Because a
  preview read the production database, a read-only check asked that database
  whether it held each column a pull request added, and a release gate asked the
  same of the whole schema before a release. With two projects, a migration per
  change and a build check that refuses a pending migration, both would fail
  every migration pull request, so they were retired with `db push`.
- **Whole-schema live-database drift blocking feature pull requests.** Running a
  two-way drift check against the shared database inside pull-request CI blocked
  every schema-bearing branch. The daily `db-live-drift.yml` stayed, and now
  compares the dev project with the history.
- **One-off constraint swap and migration logs** (`02-pre-mvp-reset-runbook.md`,
  `03-cutover-to-migrations.md`, `04-prisma-7-migration.md`): retired after the
  Prisma 7 adapter cutover and the `occurrence_no_confirmed_overlap` constraint
  were finalised. A change is a migration, never a standalone script.
