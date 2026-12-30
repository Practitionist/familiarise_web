---
title: Database environment facts
type: reference
audience: engineers and agents working with either database, a deploy or the seed
status: live
last-reviewed: 2026-12-27
---

# Database environment facts

This page answers one question: which database does what, and what surprises people? It collects the facts about Supabase, Netlify, GitHub and the seed that are easy to get wrong and expensive to find again. A fact about a vendor carries the page or observation behind it and the date it was read.

The shape of the four environments is on [the environment split](../start-here/10-environment-split.md), and the path of a schema change is on [how the database is built and changed](../start-here/12-how-the-database-is-built-and-changed.md). How the app reaches Postgres and sizes its pool is on [database connections](./database-connections.md).

```mermaid
flowchart LR
  accTitle: Which database each environment uses
  accDescr: Local checkouts, previews and the dev branch deploy read familiarise-dev, and production reads familiarise-prod. A merged migration reaches each only through the DB Migrate workflow after the owner approves it. CI builds its own throwaway Postgres.
  NP["Local .env, previews,<br/>dev branch deploy"]
  P["Production deploy<br/>and its jobs"]
  DEV[("familiarise-dev")]
  PROD[("familiarise-prod")]
  MD["Push to dev"]
  MP["Push to prod"]
  W["db-migrate.yml,<br/>owner approves"]
  CI["CI tests and build"]
  T[("Throwaway<br/>Postgres 17")]
  NP -->|"reads and writes"| DEV
  P -->|"reads and writes"| PROD
  MD --> W
  MP --> W
  W -->|"from dev"| DEV
  W -->|"from prod"| PROD
  CI --> T
```

| Database              | Who uses it                                                                                                           | How a migration arrives                                                                                |
| --------------------- | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `familiarise-dev`     | The main checkout's `.env`, previews, the `dev` branch deploy, the daily drift check (`db-live-drift.yml`, 07:03 UTC) | A push to `dev` that changes `prisma/migrations`, once the owner approves it in `database-dev`         |
| `familiarise-prod`    | The production deploy and its jobs                                                                                    | A push to `prod` that changes `prisma/migrations`, once the owner approves it in `database-production` |
| Throwaway Postgres 17 | CI's tests and build, and the owner's local check of a schema pull request (`npm run db:schema-pr-local`)             | Built from the migration history each time                                                             |

Each `db-migrate.yml` run also checks that the objects the migrations declare are there. A migration folder whose name ends in `_contract` runs only from a hand-started workflow that names it.

## 1. Supabase

Both projects run Postgres 17 in Mumbai, keep their time zone in UTC and have the Data API switched off. The app reaches Supabase's own services only through Storage, with the service-role key (`lib/supabase-storage-core.ts`, `lib/supabase.ts`). Everything else is a Postgres connection. The lockdown migration `0_baseline_01_data_api_lockdown` stays in the history as a second layer.

### 1.1 Telling the two projects apart

**Every project in a region shares the same pooler host.** The project is named only in the pooler user, `postgres.<project ref>`, so identify a project by its ref, never by its host.

- `databaseTarget()` in `scripts/ci/database-target.ts` reads the ref from the user, or from a direct `db.<ref>.supabase.co` host, and the two must agree. It answers nothing for a URL whose query string could redirect the connection, such as `host=` or `user=`.
- `wrongProject()` refuses a `db-migrate.yml` run whose `DIRECT_URL` names another project than the environment's `DATABASE_PROJECT_REF`.
- The migration gate refuses a build whose `DATABASE_URL` and `DIRECT_URL` name different databases (`scripts/ci/migrate-gate.ts`).

A ref is not a secret, since it is part of every URL the project serves. The production ref is committed in `prisma/seedFiles/seed-target.ts` so that the seed can refuse it, and the dev ref in `.claude/hooks/supabase-sql-gate.ts`. Pages do not repeat either. Connection strings, keys and passwords are never committed.

### 1.2 Things that look like faults and are not

| What you see                                                                           | What it is                                                                                                                                                                                                                                                                                                                                      |
| -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Roughly 114 `schema "pg_pgrst_no_exposed_schemas" does not exist` errors an hour       | With the Data API off, PostgREST keeps running with a placeholder schema. Supabase's troubleshooting article (updated 4 November 2026) says it "should not adversely affect the project". The hourly count is from the 12 December 2026 log review of both projects.                                                                            |
| A few duplicate-key errors on the `SystemJobExecution` primary key in the Postgres log | The ticker's deduplication working. The tick-claim route (`app/api/health/jobs/tick/route.ts`) inserts a row whose id is the tick's id, and a second claim of the same tick hits the unique violation, which becomes `{ claim: "duplicate" }`.                                                                                                  |
| Every connection to a project fails after a quiet spell                                | Supabase pauses an inactive project on some plans, after a week of low activity. A paused project can be restored from the dashboard for up to one year after the pause (Project Pausing guide, updated 22 September 2026, read 12 December 2026). An older repository note said 90 days, so read the guide again before relying on the window. |

**Do not apply the vendor's workaround for the PostgREST errors.** It creates a schema and runs `alter role authenticator set pgrst.db_schemas` in the SQL editor, which is DDL outside the migration history. The owner decided on 12 December 2026 to leave the log entries alone.

### 1.3 Replacing or creating a project

A new project has a new ref, new keys and a new pooler host, so every setting that names the old one must move. The list:

1. The Netlify context's database and Storage variables.
2. The matching GitHub environment's `DIRECT_URL`, `DATABASE_PROJECT_REF` and `NETLIFY_BUILD_HOOK_URL`, and for dev the repository-level secrets.
3. The mobile backend's database URL.
4. Every local `.env` (which never holds production's strings), the Supabase MCP configuration and the code that names a ref (`seed-target.ts`, the SQL hook, `.mcp.json.example` and its test).
5. Set the time zone before anything connects: the owner runs `ALTER DATABASE postgres SET timezone TO 'UTC'` ([every session is UTC](./database-connections.md#5-every-session-is-utc)). Then switch the Data API off.
6. Run `db-migrate.yml` before the first build, because the build prerenders pages from the database. A hosted build never applies a migration itself.
7. Check the storage buckets against [the storage map](../storage/01-storage-map-and-buckets.md) and copy any file worth keeping: a new project has no files, and the app creates its registry buckets on first use.
8. Load the reference data the owner picks (tax rates, the cancellation policy) and create the first admin with `scripts/bootstrap-admin.ts`. Production never receives the seed.

`NEXT_PUBLIC_SUPABASE_URL` is built into the bundles, so redeploy each context after changing it. Then check, in order: the migration status and `scripts/ci/check-db-sidecars.ts`, the time zone through both URLs, the ref in each Netlify context, `/api/health`, and that a preview refuses to run jobs. Before any step that could lose data, [take a backup and prove it restores](./database-backup-and-restore.md).

### 1.4 Spending

Never switch on point-in-time recovery, a larger compute or a preview branch without the owner confirming the monthly line (`.claude/skills/billing-guardrails/references/supabase.md`).

### Why two projects, and not one or a branch

**Decided** by the owner in December 2026. **In force since** 12 December 2026, when `familiarise-prod` was created for production and `familiarise-dev` for everything else.

A preview runs a branch's code. While previews shared production's database, one that read or wrote a table touched production rows, and a load test would have loaded production's pooler. The code's refusals (no jobs off production, no production-only Redis writes, no maintenance changes) reduce that, and they stay, because a preview pointed at production by mistake still needs them. The other reason is money: rows made with test payment keys must not sit in the database that live keys pay from. For example, the shared database held a test earning marked ready, which a live payout batch could have picked up. So the split had to be done before the first live keys, not when customers arrived. For the same reason nobody takes a test checkout on the production site before the live keys ([Gate 1](../finance/70-operations/07-go-live-checklist.md#gate-1-a-separate-production-database-before-the-live-razorpay-keys)).

| Considered                                                   | Why not                                                                                                                                                                                                                                       |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| One project for every environment, guarded in code           | The shared database stays a risk that has to be managed in code                                                                                                                                                                               |
| Keep the old project for production, wiped and upgraded      | Accepted on 11 December and set aside on 12 December: after a proven backup and the wipe, the owner deleted it and created a new production project instead. The plan's gain, unchanged keys and buckets, was given up. No reason is recorded |
| Wipe the old project and make it dev                         | Dev would have stayed on Postgres 15 while production ran 17, so it would not rehearse production's engine                                                                                                                                    |
| A branch of the production project                           | A preview's code would run beside real data                                                                                                                                                                                                   |
| A persistent Supabase branch instead of a second project     | Supabase's GitHub integration builds a branch from `supabase/migrations`, and this history is in `prisma/migrations` (Supabase branching guide, read 12 December 2026)                                                                        |
| A schema per pull request inside `familiarise-dev`           | Every function pins `search_path = public, pg_temp`, so triggers and `uuidv7()` would read the wrong tables. The app drops `?schema=` from its URL. The object check and the lockdown migration read `public`                                 |
| A Neon branch for each preview                               | The database and Storage stay on Supabase, so a second Postgres vendor adds a platform without removing one                                                                                                                                   |
| Apply a pull request's migration to dev so its preview works | A shared database cannot carry every open pull request's migration, and one that never merges stays applied                                                                                                                                   |

The consequence is that a preview of a schema pull request cannot show its new screens, so the owner checks them on a local database ([the rule for a schema pull request](../start-here/12-how-the-database-is-built-and-changed.md#6-the-rule-for-a-schema-pull-request)). Supabase preview branches for those pull requests are designed and **(planned)**.

## 2. Netlify

The deploy contexts and their domains are on [deployment](./README.md#2-the-three-contexts). These are the traps.

| Fact                                                                                                                                                                                                                                    | What makes it true                                                                                                                                                                               |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A variable set for all contexts has one value for all of them, production included. To give production and previews different values, set it again for each context, production first.                                                  | `netlify env:set` without `--context` writes every context ([Netlify](./netlify.md)).                                                                                                            |
| Off production, a build takes its own address. It overrides `NEXT_PUBLIC_APP_URL` and `BETTER_AUTH_URL` with the deploy's prime URL and adds that URL to `BETTER_AUTH_TRUSTED_ORIGINS`. The dashboard value is not what a preview uses. | `RESOLVED_APP_URL` in `next.config.mjs`: when `CONTEXT` is set and is not `production`, it takes `DEPLOY_PRIME_URL`, else `NEXT_PUBLIC_APP_URL`. So a preview never signs in against production. |
| A deploy sends its sign-in calls to that one address. Another address of the same deploy, such as its per-deploy permalink, does not sign you in.                                                                                       | The same override.                                                                                                                                                                               |
| To see what a deploy really uses, ask the deploy, not the dashboard: start a sign-in and read the `redirect_uri` the redirect carries.                                                                                                  | Observed on the `dev` branch deploy, 12 December 2026.                                                                                                                                           |
| A value exported in the build's shell does not reach the functions at runtime. Only a value set in the Netlify UI, CLI or API carries the Functions scope.                                                                              | Netlify, "Environment variables overview", read 12 December 2026.                                                                                                                                |
| A build hook URL is a secret. A call to it starts a build of the branch the hook names, so keep one per environment and treat it like a password.                                                                                       | The owner reported it.                                                                                                                                                                           |
| The site password lives only in the Netlify dashboard (Password Protection, "Protect all deploys"). No file holds it and no document may.                                                                                               | `.claude/skills/schema/references/runbook-cutover.md`, "The production fence"; the owner keeps it in a password manager.                                                                         |

**Example.** The dashboard shows production's `BETTER_AUTH_URL` for a preview. The build overrides it, so sign-in on the preview returns to the preview.

## 3. GitHub

| Fact                                                                                                                                                                                | What makes it true                                                                                                                                                                                                                                     |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| An environment secret falls back to the repository secret of the same name, so an environment that lacks `DIRECT_URL` would silently use the repository's database, which is dev.   | The step "The database URL belongs to this environment" in `.github/workflows/db-migrate.yml` refuses a `DIRECT_URL` that names another project than `DATABASE_PROJECT_REF`. GitHub's secrets pages (read 12 December 2026) do not state the fallback. |
| Required reviewers, wait timers and custom protection rules depend on the repository's visibility or plan. Check before making it private, or the owner's approval step may vanish. | GitHub, "Deployments and environments", read 12 December 2026.                                                                                                                                                                                         |
| A merge commit marks every pull request whose head it contains as merged, even one still under review. A squash merge does not.                                                     | GitHub marks a pull request merged when its head becomes reachable from the base. The merger's rule is `.claude/skills/workflow/references/merge-protocol.md`.                                                                                         |

## 4. The seed and QA

The owner runs the seed. It never writes to production.

```mermaid
flowchart TB
  accTitle: What the seed checks before it writes
  accDescr: The seed refuses a URL that does not name one database, refuses the production project, and refuses unless SEED_TARGET_CONFIRM names the dev project's ref, or the host for a database outside Supabase.
  S["npm run db:seed"]
  A{"URL names one<br/>database?"}
  B{"Production<br/>project?"}
  C{"SEED_TARGET_CONFIRM<br/>matches?"}
  NO["Refuse"]
  GO["Seed"]
  S --> A
  A -->|"no"| NO
  A -->|"yes"| B
  B -->|"yes"| NO
  B -->|"no"| C
  C -->|"no"| NO
  C -->|"yes"| GO
```

| Check                 | What to set                                                                                                                  |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| One database          | A `DATABASE_URL` that `databaseTarget()` can read                                                                            |
| Not production        | Nothing overrides this refusal                                                                                               |
| `SEED_TARGET_CONFIRM` | The project ref in `DATABASE_URL` on Supabase, or the host elsewhere. The ref is the check because the pooler host is shared |

All three are `seedTargetRefusal()` in `prisma/seedFiles/seed-target.ts`, called from `prisma/seed.ts`.

### Seeded second factors

Seeded TOTP secrets are derived from and encrypted with the `BETTER_AUTH_SECRET` of the machine that ran the seed (`deriveSeedOperatorTotpSecret()` and `buildSeedOperatorTwoFactorRow()` in `prisma/seedFiles/seed-two-factor.ts`). A deploy with another secret cannot decrypt them: the second-factor step answers 500 and the function log shows `invalid tag`.

The owner repairs it, with the main checkout's `.env` loaded and holding the secret of the deploy under test:

```bash
npx tsx -r dotenv/config scripts/auth/repair-qa-operator-2fa.ts          # dry run
npx tsx -r dotenv/config scripts/auth/repair-qa-operator-2fa.ts --apply  # write
```

The script takes only the seeded `qa-admin-N` and `qa-staff-N` accounts that enrol TOTP, and refuses every other address, the 2FA-exempt QA accounts and real operators among them. It also clears a lock left by wrong codes. Do not copy the secret from `netlify env:get` inside a worktree, which prints a message instead of the value. After it, `npm run qa:totp -- <email>` prints a working code.

### Email codes

An email code cannot be read back. The `Verification` table stores it hashed with its attempt count (`verification.storeIdentifier` and `emailOTP.storeOTP` in `lib/auth.ts`), and a mail held by the pre-launch delivery guard (`DEAD_LETTER`, `held:pre-launch`) carries a placeholder body ([email](../email/README.md)). A QA run that needs to sign in uses a seeded account ([which account for what](../start-here/10-environment-split.md#4-which-qa-account-to-use-for-what)) or an address that receives mail.

### Database writes through the Supabase MCP

Reads run freely. On `familiarise-dev`, data writes (`INSERT`, `UPDATE`, `DELETE`, `MERGE`) also run without a prompt when the call carries the dev `project_id`, so an agent can create the rows a QA run needs. DDL there, and every write on `familiarise-prod`, on another project or with no `project_id`, needs the owner's approval in the session; in bypass-permissions mode it is blocked (`.claude/hooks/supabase-sql-gate.ts`, `prisma/AGENTS.md`). A data write is never a schema change: a column or a constraint goes through a migration.

## Where in code

- `scripts/ci/database-target.ts`: the project a URL names, and the project check.
- `prisma/seedFiles/seed-target.ts`, `prisma/seed.ts`: the seed's refusal.
- `prisma/seedFiles/seed-two-factor.ts`, `scripts/auth/repair-qa-operator-2fa.ts`: seeded second factors.
- `next.config.mjs`: `RESOLVED_APP_URL`.
- `.github/workflows/db-migrate.yml`, `db-live-drift.yml`, `scripts/ci/migrate-gate.ts`: how a migration reaches a database.
- `app/api/health/jobs/tick/route.ts`: the tick claim.

## Deprecated & Superseded Approaches

- **One `familiarise` project for every environment.** Two projects replaced it on 12 December 2026.
- **Keeping that project for production, or upgrading it in place from Postgres 15.** Production got a new project.
- **A new dev project with production left on the shared one.** It would have left the test money rows beside live payouts.
- **Splitting at launch, or when customers arrive.** The live payment keys are the trigger.
- **Marking an existing database's migration history as applied.** Both projects were built from the history.
- **A 90-day restore window for a paused project**, and **required reviewers "on paid plans"**. Both were wrong readings of the vendor's pages.
- **Reading `BETTER_AUTH_URL` from the Netlify dashboard** to learn what a preview uses. The build overrides it.
- **A QA brief that reads the email code from `Verification`.** The code is stored hashed.
