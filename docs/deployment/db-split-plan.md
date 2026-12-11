---
type: how-to
---

# Splitting the production database from preview and dev

**Status: not done.** Production, deploy previews, branch deploys and local development all use one Supabase project today. This page is the plan for separating them.

**Which project is which (owner decision of 2026-12-02).** The split uses two Supabase projects, not Supabase branching:

- **Production is a new project.** It starts empty, and its schema is built with `npx prisma migrate deploy` from the versioned migration history. That history does not exist on `dev` yet: it arrives with the cutover to versioned migrations ([the schema freeze and cutover plan](../prisma/02-schema-freeze-and-migration-cutover.md)), so building production is **(planned)** and cannot start before that cutover is merged.
- **Today's shared project becomes dev and previews.** Deploy previews, the `dev` branch deploy and every local checkout stay on it, with all the test and seed rows it holds.

The split is gated on three events: the upgrade of the Supabase organisation to the Pro plan, the versioned-migration cutover, and the first live Razorpay keys. Owner decision of 2026-12-01: the split is a go-live gate ([Gate 1 of the go-live checklist](../finance/70-operations/07-go-live-checklist.md#gate-1-a-separate-production-database-before-the-live-razorpay-keys)), not something to wait for the first customers to trigger. Until the Pro upgrade and the cutover are done nobody should follow the steps below, and the live keys do not go in until the split is.

The [load-test plan](../enterprise/50-operations/11-load-test-plan.md) can only run after this split.

## Why the split exists

A preview runs the branch's code against production's database. The code now stands down where it can: previews refuse every background job, skip the production-only Redis writes, and refuse maintenance changes (see the decision record). The database itself is still shared, so a preview that reads or writes a table still touches production rows, and a load test would load production's connection pooler. The split removes the shared database as a risk instead of managing it in code.

The shared database also holds the sandbox's money rows: test-mode earnings batched into `APPROVED` payouts and spent owed-refund markers (`Payment.refundOwedKey`). Once live keys and live payouts are on, nothing reliably marks those rows as test data (`Payment.isMockPayment` names the checkout rail, not the money; see the checklist), so they would be paid with real money. That is why the split is tied to the live keys, and why production is the project that moves: the test rows stay on the existing project, which becomes dev, and the new production project starts with none. The checklist's Gate 1 queries (markers, open payouts, unbatched earnings on both rails, and terminal disputes without a decision time) run on the new production project and must return nothing.

A worked example. Call the new project `prod-ref` and the existing one `dev-ref` (placeholders for the two project references; never write a real one in a doc). Today the existing project holds a ₹1,686.74 (168,674 paise) `READY` test earning with no payout row. After the split, the Netlify production context points at `prod-ref`, and the deploy-preview context, the branch-deploy context and every local `.env` point at `dev-ref`. The earning is still on `dev-ref`, where no live key ever reaches it. Gate 1's earnings inventory, run with `prod-ref`'s connection string, returns no row, because `prod-ref` was built empty by `migrate deploy` and no environment wrote a test row to it.

## Two projects, not branching

| Option                            | What it is                                                                                                                             | Cost per month                                                                                                                                                                             | Fit for this repository                                                                                                                                                                                                                                                                                                                                                   |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Two Supabase projects (chosen) | A new, empty project for production. The existing project keeps deploy previews, the branch deploy and every local `.env`.             | About $10 for a Micro compute instance. The Pro plan's $10 compute credit covers one Micro instance, so one of the two projects pays its own compute.                                      | Chosen by the owner on 2026-12-02. Production's schema comes from the versioned migration history with `migrate deploy` **(planned, after the cutover)**; the existing project keeps its schema.                                                                                                                                                                          |
| 2. Supabase branching             | A persistent branch of the production project, created and migrated by Supabase, with its own database and its own connection strings. | About $0.01344 per branch-hour, which is about $9.81 for a 730-hour month, for a branch on Micro compute. Compute credits do not apply to branches, and the Spend Cap does not cover them. | Not chosen. A GitHub-connected branch builds its schema from versioned migrations in the repository, and this repository has none yet: it uses `db push` plus hand-applied sidecars (see the schema freeze document). A dashboard-created branch can start from a schema dump instead, but dashboard branching is in public alpha and gives no per-pull-request database. |

The two options cost about the same, so cost does not decide it. Revisit branching after the cutover to versioned migrations, because branching then also gives per-pull-request databases.

Sources, read on 2026-10-31:

- Branching billing, including the $0.01344 hourly figure and "Compute Credits do not apply to Branching Compute": <https://supabase.com/docs/guides/platform/manage-your-usage/branching>
- How branching builds a schema from repository migrations, and persistent branches: <https://supabase.com/docs/guides/deployment/branching>
- Micro at about $10 a month with 200 pooler clients and 60 direct connections; Small at about $15 with 400 and 90: <https://supabase.com/docs/guides/platform/compute-and-disk>
- Pro from $25 a month with a $10 compute credit, and branching at $0.01344 per branch-hour: <https://supabase.com/pricing>

One figure disagrees with itself on Supabase's own page: the billing example for branching appears to subtract the $10 credit from a total that includes branch compute, while the FAQ says credits do not apply. Treat the FAQ as authoritative, and confirm with Supabase support before relying on either if the choice ever turns on it.

## Steps

The owner or a human operator runs every step that writes to a database. No agent runs `db push`, `migrate deploy`, a seed or any DDL (`AGENTS.md` section 2.3). Steps 1 to 6 touch only the new project, so production keeps serving from the existing project until step 7.

1. **Create the production project.** In the same Supabase organisation as today's project, create a project in the same region (Mumbai, `ap-south-1`). Choose Micro compute. Name it so nobody mistakes which is which (for example `familiarise-prod`), and give the existing project a name that says dev. A Supabase project's region is fixed when it is created, and the owner decided on 7 December 2026 that production is a new project in Mumbai (`ap-south-1`), in a company-owned Supabase organisation on the Pro plan: today's organisation, renamed to the company, given a second owner and company billing, and upgraded to Pro at go-live, so the dev project also stops pausing and gets daily backups.
2. **Create the storage buckets.** Storage keys belong to a project, so the new project needs the same bucket names and policies the app uses (read in `lib/supabase-storage-core.ts`). Files already uploaded stay in the existing project with the rest of the test data.
3. **Record the new connection strings.** Copy the pooled connection string (for `DATABASE_URL`) and the session-mode pooler string (for `DIRECT_URL`) from the new project. `prisma.config.ts` binds the Prisma CLI to `DIRECT_URL`.
4. **Apply the schema and the sidecars (planned: waits for the versioned-migration cutover).** With only the new project's strings in the shell, run `npx prisma migrate deploy`, which builds every table from the migration directory the cutover adds (it does not exist yet) on the empty project; never run `db:push` against it, because production's schema comes only from the migration history. Today, before the cutover, `npm run db:push` is how the existing project gets its schema. That script runs the push preflight (`scripts/db/preflight-push.ts`), `prisma db push`, then `npm run db:sidecars` (`scripts/db/apply-sidecars.ts --all`), which applies every file in `SIDECAR_FILES` (`scripts/db/sidecar-objects.ts`), including `database-settings.sql`, which sets the database time zone to UTC for new sessions, and finally `scripts/ci/check-db-sidecars.ts`, which asserts every named sidecar object exists and that the session and the database time zone are UTC ([the database time zone](../prisma/README.md#the-database-time-zone-is-utc)). The cutover plan then rebuilds the existing project from the same migration history and reseeds it as dev (its step "Rebuild today's project as dev and previews"), so later migrations deploy to both projects.

   Before any traffic, the owner sets the new production project's time zone to UTC with one statement, run as the database owner on the new project's `DIRECT_URL`. The step is this statement, not `npm run db:sidecars`: the migration directory the cutover adds holds no time-zone setting, and the cutover removes that script and `prisma/sql/`, so the script cannot be relied on in the tree that builds production.

   ```sql
   DO $$
   BEGIN
     EXECUTE format('ALTER DATABASE %I SET timezone TO %L', current_database(), 'UTC');
   END
   $$;
   ```

   The setting reaches new sessions only. Then check it twice, each on a new session: `SHOW timezone;` on `DIRECT_URL` and again through the pooled `DATABASE_URL` must both answer `UTC`. `scripts/ci/check-db-sidecars.ts` makes the pooled check when the tree has it ([Part 7 of the go-live checklist](../finance/70-operations/07-go-live-checklist.md#part-7-a-new-database-or-supabase-project)). Point nothing at the project before both answers are `UTC`. The first rehearsal of the cutover on an empty project includes this step.

5. **Check the operator-applied SQL files.** `prisma/sql` also holds `org-data-export-artifacts.sql`, `reconciliation-cursors.sql` and `support-auto-close-progress.sql`. `scripts/db/apply-sidecars.ts` does not run them. The cutover plan says the reconciliation file adds only columns and indexes that `prisma/schema.prisma` already declares, so the migration history creates those objects. Read `org-data-export-artifacts.sql` and `support-auto-close-progress.sql` against the freshly built project and apply any statement whose object is still missing. This plan could not verify that no such statement is missing.
6. **Do not seed production.** The new project never receives the synthetic seed in `prisma/seedFiles/`. What it needs before traffic, such as the first operator accounts, the TDS rate table (`prisma/seedFiles/15a-create-tds-rates.ts`) and the platform cancellation policy (`prisma/seedFiles/15b-create-cancellation-policy.ts`), is an owner decision not recorded here. None of those creates an earning, a payout or an owed-refund marker. The existing project keeps its seed; reseed it as before, with `SEED_TARGET_CONFIRM` set to its host (`prisma/seed.ts` refuses to run otherwise), after confirming the project reference in the pooler username (`postgres.<project-ref>`) is the dev project's.
7. **Change the environment variables** as the next table says, then redeploy production.
8. **Verify** in the order the verification section gives.

## Environment changes by place

| Place                          | Variables                                                                                             | Change                                                                                                                                                                                                                                    |
| ------------------------------ | ----------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Netlify, production context    | `DATABASE_URL`, `DIRECT_URL`, `NEXT_PUBLIC_SUPABASE_URL`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | New values for the new production project. `NEXT_PUBLIC_SUPABASE_URL` is inlined at build, so redeploy production after the change. The ticker and every job run in this context, so they move with it.                                   |
| Netlify, deploy-preview        | The same five                                                                                         | No change: they stay on the existing project, which is now dev. Keep `NEXT_PUBLIC_SENTRY_ENVIRONMENT=preview` and a separate `CRON_SECRET` (see [Netlify environment contexts](./netlify.md#environment-variables--whats-there-and-why)). |
| Netlify, branch-deploy         | The same five                                                                                         | No change, same as deploy-preview. `dev.familiarisenow.com` is a branch deploy, so it stays on the existing project.                                                                                                                      |
| Local `.env` in every worktree | `DATABASE_URL`, `DIRECT_URL`, `SEED_TARGET_CONFIRM`, and the Supabase storage variables               | No change: they already point at the existing project. Local `next dev` still runs jobs (it is not a deploy), against the dev database. Never copy the production project's strings into a local `.env`.                                  |
| GitHub Actions secrets         | `DATABASE_URL`, `DIRECT_URL`                                                                          | The scheduled drift check and the release schema gate must read production, so their secrets move to the new project. The race-condition suite stays on the existing project, which needs a second secret pair.                           |
| Upstash Redis                  | `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`                                                  | Optional and separate from this split. Rate-limit buckets, slot locks and the payout and checkout mutexes stay shared between production and previews unless previews get their own Redis database.                                       |
| Vendors                        | Razorpay, Stream, Resend, Novu keys                                                                   | The split adds no endpoint. Whether previews use sandbox vendor keys is set in the Netlify UI and cannot be verified from the repository; confirm it, because previews keep the database that holds the test data.                        |

Three ordering rules apply. The build prerenders static pages against the database (the `P2022` entry in the Netlify troubleshooting table), so the new project's schema must exist before the first production build that reads it. A build never runs `db push` or `migrate deploy`. And between the switch in step 7 and the live keys, nobody takes a test checkout on the production site: production still runs on test keys until go-live step 7, so such a checkout would write a test row to the new project and fail Gate 1.

## Verification

Run these in order. The first three read only the new project and come before any variable changes; the rest follow the production redeploy.

1. With the new project's `DIRECT_URL`, run `npx prisma migrate status` **(planned, after the cutover)**: it must report that the database schema is up to date. Run `npx tsx scripts/ci/check-db-sidecars.ts` with the same strings: it must pass.
2. Read-only on the new project, run `SHOW timezone;` on a new session of `DIRECT_URL` and on a new session of the pooled `DATABASE_URL`. Expect `UTC` from both.
3. Read-only on the new project, run every query in Gate 1 of the go-live checklist. On a project built empty each count is `0` and each list returns no row. Stop on any other result.
4. After step 7's redeploy, in the Netlify UI, list the variables per context and confirm that the production `DATABASE_URL` names the new project and the deploy-preview and branch-deploy `DATABASE_URL` values name the existing one: the project reference in the pooler username (`postgres.<project-ref>`) and in the `DIRECT_URL` host (`db.<project-ref>.supabase.co`). The pooler host itself is shared by every project in the region, so a matching host proves nothing. Print the references only, never the values.
5. Open `/api/health` on production and on a preview and confirm each database is connected. Confirm a new production `cron-tick` row appears in the new project's `SystemJobExecution` once the fleet is running.
6. Open a preview, sign in as a seeded user, and book one session. Then check that the new production project's `Appointment` count did not change (read-only query).
7. Confirm that a preview still refuses jobs: `POST /api/cleanup/<job>` with the preview's own `CRON_SECRET` answers 409 `JOB_RUN_PRODUCTION_ONLY`.
8. Immediately before the live keys, run Gate 1's queries on the new project again. That includes an earning on either payout rail that no payout has claimed yet (`READY`, `PENDING`, `HELD` or `PENDING_TRUST`), even when there are no owed-refund markers and no payout rows: the first weekly batch claims a `READY` one. This runbook states no pass criterion of its own, so it cannot drift from the checklist.

## Rollback

Before the live Razorpay keys, the rollback restores today's shared posture: set the production context's five variables back to the existing project's values and redeploy. This rollback exists only until today's project is rebuilt as dev in the cutover plan: until then the split leaves the existing project untouched, so nothing has to be restored on it, and after the rebuild it holds only reseeded dev data, so production fixes forward on the new project. Delete nothing on the new project until a week after the split, so a revert never has to rebuild it. Once the live keys are in, production never returns to the existing project: it holds the test money rows that Gate 1 keeps away from live keys, so fix forward on the new project instead.

## Related

Issues #2466 and #2460. The versioned-migration cutover, including the rebuild of today's project as dev and its own database-split section, is in [the schema freeze and cutover plan](../prisma/02-schema-freeze-and-migration-cutover.md).

## Deprecated & Superseded Approaches

- **Split before launch (2026-10-30), then split on the arrival of customers (2026-10-31).** The first decision split the database ahead of launch; the second kept the shared database until customers arrive. The owner decision of 2026-12-01 replaced both with the live keys as the trigger, because test-mode money rows in the shared database can be paid once live payouts are on.
- **A new dev project, with production staying on the existing one (plan of 2026-10-31, never carried out).** It moved previews and `dev` to a new project built with `db push` and left production where the test money rows are, so it needed a reset of those rows before the live keys. The owner decision of 2026-12-02 moved production instead. Do not follow it.
- **Marking the existing project's migration history as applied (the earlier baseline plan).** The cutover no longer baselines the existing project in place; it rebuilds it from the migration history and reseeds it as dev, so nothing is marked applied by hand.
- **Refusing writes in code as the only protection.** The refusals shipped in the preview-isolation change are a mitigation for the shared database, not a substitute for the split. Delete none of them when the split lands: a preview that is mis-pointed at production still needs them.
