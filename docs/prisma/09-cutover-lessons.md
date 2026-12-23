---
type: explanation
---

# What the database cutover taught us

The cutover moved this repository from `db push` to versioned migrations and split the one shared Supabase project into a development project and a production project. Dev moved on 11 and 12 December 2026 and production on 12 December, so these lessons come from the rehearsals and from both real moves; `docs/deployment/db-split-plan.md` records what actually happened. The plan is in `02-schema-freeze-and-migration-cutover.md`, the rehearsals are in `08-cutover-rehearsals.md`, and the steps are in `.claude/skills/schema/references/runbook-cutover.md`. This page does not repeat them. It records the traps that the plan did not predict, so the next person who runs a cutover, a database reset or a long chain of pull requests does not meet them again. Each lesson says what happened, why, what to do instead, and where the guard now lives.

A few lessons come from events that left no trace in the code, such as a Supabase dashboard action or a review discussion. Those say "the owner reported" or "observed" and name no enforcer, because there is none to name.

## 1. A merge commit marks every contained pull request merged

**What happened.** The pull request that added the migration history (`feat(migrations): the migration history that builds the database from nothing`, #3378) was merged into `feat/cutover-baseline` with a merge commit. The head of an earlier pull request (`fix(baseline): erasure holds on a missing bucket, vendor steps always start, a draft cancel only rewinds its own contract`, #3377) was already inside that history, so GitHub closed #3377 as merged one second later. The owner reported that #3377's last review still asked for a change.

**Why.** GitHub marks a pull request merged when its head commit becomes reachable from the base branch. A merge commit brings in every commit on the merged branch, including commits that belong to other open pull requests. A squash merge brings in one new commit and leaves them alone.

**What to do instead.** Before choosing a merge commit over a squash, ask what the branch contains: `git log --oneline origin/<base>..origin/<branch>`, then `git merge-base --is-ancestor <other-pr-head> origin/<branch>` for each open pull request that targets the same base. Where another pull request's head is inside, squash, or merge the contained pull request first.

**Where the guard lives.** Nowhere in code. It is a rule for the person who merges: `.claude/skills/workflow/references/merge-protocol.md`.

## 2. Chained pull requests after a squash

**What happened.** Pull requests were chained: each branch was cut from the one before it. After the first was squashed into the integration branch, the next still contained the first's original commits, which the squash commit does not contain as ancestors. Merging the next one would replay or conflict on the first's changes.

**Why.** A squash writes a new commit with a new hash. Git cannot tell that the new commit and the old commits carry the same change.

**What to do instead.** On the next branch, run `git merge -s ours origin/<integration>`. That records the squash commit as an ancestor and keeps the branch's own files unchanged. It is safe only when the integration branch's tree equals the tree of the squashed pull request's head and that head is already in the next branch, because `-s ours` discards everything the integration branch has that the branch lacks. Check both first: `git rev-parse origin/<integration>^{tree}` and `git rev-parse <squashed-head>^{tree}` must print the same hash, and `git merge-base --is-ancestor <squashed-head> HEAD` must pass on the next branch. The second check catches a commit added to the first pull request after the next branch was cut: the trees still match, but the next branch lacks that commit, so merging it later would undo the change. If either check fails, merge normally instead. The orchestrator's script compared the two trees every time before it ran the merge.

**Since then.** `-s ours` needs the trees to match. The method now used names the parent's last head as the merge base, which keeps both sides even when the integration branch has moved on.

**Where the guard lives.** The recipe in `.claude/skills/workflow/references/merge-protocol.md`.

## 3. Migrating from the wrong folder looks like success

**What happened.** `prisma migrate deploy` was run from a checkout that had no `prisma/migrations` directory, against an empty database. It printed "No pending migrations to apply" and exited successfully. The database stayed empty. This was observed during the cutover; it was not reproduced again for this page.

**Why.** Prisma judges "pending" by the folder it finds. With no folder there is nothing to apply, and nothing to apply is a success.

**What to do instead.** After every `migrate deploy`, check the result and not the exit code. Run `npx tsx scripts/ci/check-db-sidecars.ts` with `DATABASE_URL` set to the same direct URL you migrated (`db-migrate.yml` sets both `DATABASE_URL` and `DIRECT_URL` to the environment's `DIRECT_URL`), which asserts that every sidecar object (each constraint, trigger and index that `prisma/sql/*.sql` declares) exists in the database, so an empty database fails it. `db-migrate.yml` runs it right after `prisma migrate status` for this reason. The rehearsal scripts have a second guard: they take their root from `git rev-parse --show-toplevel` of the directory they run in (`scripts/dev/cutover-rehearsals/lib.sh`), and `reh_assert_history` stops when `prisma/migrations/migration_lock.toml` is missing. So start a rehearsal from the checkout that holds the history you mean to test.

**Where the guard lives.** `scripts/ci/check-db-sidecars.ts` in the `db-tests` job and in `db-migrate.yml`; `reh_assert_history` in the rehearsal helpers.

## 4. The seed confirmed a host, and Supabase pooler hosts are shared

**What happened.** `prisma/seed.ts` used to refuse to run unless `SEED_TARGET_CONFIRM` equaled the host in `DATABASE_URL`. That worked while one project served everything. After the split, the development and production URLs name the same pooler host, so a confirmation equal to the host could not tell them apart.

**Why.** Supabase gives every project in a region the same pooler host, for example `aws-0-<region>.pooler.supabase.com`. The project is named only in the user, as `postgres.<project ref>`. A host is therefore not an identity. `databaseTarget()` in `scripts/ci/database-target.ts` reads the project from that user for exactly this reason.

**What to do instead.** Confirm the project ref, never the host, and refuse the production project outright. `seedTargetRefusal()` in `prisma/seedFiles/seed-target.ts` does both and `prisma/seed.ts` calls it: on a Supabase URL it demands that `SEED_TARGET_CONFIRM` equals the project ref, on any other it demands the host, and it refuses the production project whatever the confirmation says.

**Where the guard lives.** `seedTargetRefusal()` and its test. The ref itself is a project identifier and is kept out of this page.

## 5. Rehearsal 9 leaves tables without migration history

**What happened.** Rehearsal 9 builds the baseline on the project that becomes dev, with plain queries. It leaves the tables in place and writes no `_prisma_migrations` row. A later `migrate deploy` on that project would fail, because the tables already exist. The owner deleted the dev project and created a fresh empty one, then built it with `migrate deploy`.

**Why.** The rehearsal script checks what only Supabase has (roles, the Data API lockdown, the pooler). It does not run Prisma's own bookkeeping. `unmigratedRefusal()` in `scripts/ci/migrate-gate.ts` is the guard for the symptom: a database with tables and no history is refused with the code `P3005` in the message.

**What to do instead.** Treat the rehearsal project as spent. Recreate it empty, or reset it to no relation in `public`, before the real build, and let `db-migrate.yml` build it. The runbook's reset step (`runbook-cutover.md`, "Rehearsal 9", step 8) does the same by emptying the schema; recreating the project was what was done in practice.

**Where the guard lives.** `scripts/ci/migrate-gate.ts` refuses the build; the runbook step names the reset.

## 6. Netlify settings

**What happened.** Four things surprised us when each context was pointed at its own database.

- **A value set for all contexts has no per-context values.** `netlify env:set NAME value` without `--context` writes every context at once (`docs/deployment/netlify.md`, "Set for ALL contexts at once"). The way to give production and previews different values is to rewrite the variable per context, with `--context production` first so production's value is kept, and then `--context deploy-preview` and `--context branch-deploy`. Read the result back with `netlify env:list --context <context> --json` and print only prefixes, never values. The MCP path cannot edit a value held in the `all` context and answers 422 (`.claude/skills/deployment/netlify/mcp-and-cli.md`).
- **A branch can have its own value.** `netlify env:set NAME value --context branch:<name>` sets a value for one branch only, so a single branch can use a different database from every other deploy. The CLI's own help documents this form.
- **A build hook can build a branch that is not in the allowed list.** The site auto-deploys only `prod` and `dev` (`docs/deployment/netlify.md`, "Allowed branches"). The owner reported that a build hook for any other branch still built it. Do not rely on the allowed-branch list to stop a build that somebody can trigger by hand.
- **Keep `?pgbouncer=true` on the pooled URL, as production has it.** The application never reads this parameter: `utcPoolConfig` in `lib/db/utc-session.ts` drops every key it does not allow. It is kept so that the development and production URLs differ only in the project. No code path that needs it was found; if one exists, it is outside this repository.

**What to do instead.** Change one variable at a time per context, and list every context afterwards. The check is by eye, because nothing in code compares a preview's database with production's. `docs/deployment/db-split-plan.md`, section "Verification", Phase 1, step 3, says what each context must name.

**Where the guard lives.** `.claude/skills/deployment/netlify/mcp-and-cli.md` and `docs/deployment/netlify.md`.

## 7. CI's build reads no hosted database

**What happened.** The Build job, which prerenders pages and so reads a database, took its `.env` from the `ENV_FILE` secret. After the split, that job had to read the development database, and the `DATABASE_URL` inside the secret named another one. The first fix appended the repository's `DATABASE_URL` and `DIRECT_URL` secrets after the file, so the Build job read dev. That coupled the build to the migration order: a pull request that renamed a table or added a column a prerendered page reads failed the Build job until the migration had run on dev, and that can only happen after the merge.

**Why.** `dotenv` keeps the last value for a repeated key, so what is written after `ENV_FILE`'s contents overrides it, and what is written before does not. And no hosted database can hold a pull request's schema before the pull request merges.

**What to do instead.** The Build job builds its own database: a throwaway `postgres:17` container, filled by `prisma migrate deploy` from the pull request's migrations, as the `db-tests` job does. It reads no secret and writes no `.env`: every value it needs is a fake one in the job's `env:` block. The decision is `docs/decisions/2026-12-12-ci-build-on-a-throwaway-database.md`.

**Where the guard lives.** The `env:` block and the "Build the database from the migration history" step of the Build job in `.github/workflows/ci.yaml`.

## 8. GitHub settings

**What happened.** Four settings behaved differently from what was assumed.

- **Check that a ruleset matches the branch you think it does.** The owner reported that the old ruleset applied to no branch for about two years, because its pattern was written as one quoted string. The live ruleset (`default`) now lists `refs/heads/dev` and `refs/heads/prod` as two separate entries; read it with `gh api repos/<owner>/<repo>/rulesets/<id> --jq .conditions.ref_name`. Read the list after any edit, because a ruleset that matches nothing looks the same as one that works.
- **A "restrict updates" rule blocks every merge unless the merger can bypass it.** The temporary freeze ruleset on `dev` carries the rule `update` and a bypass for the repository-admin role. A merge by an admin who bypasses it goes through `gh pr merge --admin`. Without that bypass nobody can merge, including the owner.
- **Environment required reviewers exist only on public repositories for Free, Pro and Team plans.** GitHub's documentation ("Deployments and environments") says so, and says the same of custom protection rules and of letting administrators bypass them. This repository is public today, so `db-migrate.yml`'s `database-production` and `database-dev` environments can require the owner's approval. Making the repository private would remove that approval step, and a new approval design would be needed first.
- **An environment secret falls back to a repository secret of the same name.** A missing environment `DIRECT_URL` would silently reach the repository's database. The step "The database URL belongs to this environment" in `db-migrate.yml` checks for this.

**Where the guard lives.** `.github/workflows/db-migrate.yml`; the rulesets themselves are GitHub settings and are not in code; `.claude/skills/schema/references/migration-tooling-framework.md` for the approval design.

## 9. The first `dev` build after the merge refused, and that is the design

**What happened.** After the baseline merged into `dev`, the first build refused because two migrations were pending. The approved `db-migrate.yml` run applied them and fired the Netlify build hook, and the rebuilt site passed.

**Why.** The build asks `prisma migrate status` through `scripts/ci/migrate-gate.ts` and stops when the database lacks a migration, so code never goes live ahead of its schema (`netlify.toml` names the same check). `db-migrate.yml` applies the migrations after the owner's approval and then calls the hook, "so the build's own migrate-status check passes".

**What to do instead.** Expect a refused build after any merge that adds a migration, and run the approved workflow instead of retrying the build or editing the gate. A refused build there is the system working. A refused build with no pending migration to explain it is a different problem and needs reading.

**Where the guard lives.** `scripts/ci/migrate-gate.ts`, `netlify.toml`, `.github/workflows/db-migrate.yml`. The refusal text names the workflow.

## 10. External review converges slowly on concurrency code

**What happened.** The sweep that finishes an account erasure was reviewed over many rounds. Each round found a rarer case than the one before it. The owner reported the pattern and adopted a stopping rule.

**Why.** Concurrency code has a long tail of interleavings. A reviewer that looks hard enough will always find the next one, and each fix adds the code in which the next one lives.

**What to do instead.** Only a finding that could lose money, lose or expose data, or let the wrong person in during normal use blocks a merge. Every other finding becomes an issue. State the rule in the pull request when you apply it, and open the issue before merging.

**Where the guard lives.** Nowhere in code. It is an owner decision, recorded for agents in `.claude/skills/workflow/references/merge-protocol.md`.

## 11. Supabase facts met on the way

- **The Free plan allows two active free projects.** Supabase counts them for every organisation you own or administer, so a project in another organisation can use the quota. A paused project does not count (Supabase billing FAQ, "How many free projects can I have?").
- **A paused project can be restored from the dashboard for up to one year.** Supabase's Project Pausing guide (updated 22 September 2026, read 12 December 2026) says "You can restore a paused project for up to 1 year after it was paused", and that a Free project is paused after low activity over a 7-day period. An earlier version of this page said 90 days; no current page says that. Read the guide again before depending on the window.
- **A new project can be handed a server started earlier.** The owner observed that a project's creation time can predate the request that created it. Do not read a creation time as proof that the project is empty; check its catalog.
- **After the rename maps went, `users` is `"User"`.** The baseline creates `"User"` and `"Account"`, not `users` and `accounts` (`prisma/migrations/0_baseline/migration.sql`; the decision is `docs/decisions/2026-12-11-baseline-drops-maps.md`). Raw SQL, saved queries and Supabase MCP reads written against the old names fail on the migrated database.

## 12. A backup of the shared database restores in seconds

`pg_dump -Fc --schema=public` of the shared database restored into local Postgres 17 in 3 seconds with every row. Two steps are needed. Create `btree_gist` first, because the exclusion constraints need its operators. Restore with `--no-owner --no-privileges`, so the Supabase roles that a local server lacks do not cause errors. The owner reported the figure; it was not measured again for this page. `08-cutover-rehearsals.md` section 5 covers the rehearsal dump of a seeded copy and what a dump does not carry, which is why restoring `--create` or setting the time zone again still applies.

## 13. Recreating a project changes everything that names it

**What happened.** The plan kept production on today's project, wiped and upgraded in place, so its connection strings, keys and buckets would not change. After the wipe, the owner instead had the old project deleted and created `familiarise-prod`. A Supabase project's ref is part of its direct host (`db.<ref>.supabase.co`), of its pooler user (`postgres.<ref>`), of its API URL (`https://<ref>.supabase.co`) and of its storage URLs, and a new project gets new API keys and a new database password. The pooler host itself can differ too, because it belongs to the region cluster the project lands on. Nothing that named the old project kept working.

**Why.** A ref is an identity, not a label: renaming a project keeps it, deleting and recreating does not. The plan's "production keeps its project" was the only reason those settings could stay as they were.

**What to do instead.** Before deleting a project, list every place that names it and move each one in the same window:

- the Netlify production context: `DATABASE_URL`, `DIRECT_URL`, `NEXT_PUBLIC_SUPABASE_URL` (inlined at build, so redeploy), `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`;
- the `database-production` GitHub environment: its `DIRECT_URL` secret and its `DATABASE_PROJECT_REF` variable, which `scripts/ci/database-target.ts` compares, so a stale ref refuses the run rather than reaching the wrong project;
- the mobile backend's database URL and any key it holds;
- code and configuration that name the ref: the seed's production refusal, `.mcp.json.example`, and any allowlist or deny list of project refs;
- storage buckets, which are created again in the new project.

Then read each one back: the ref in every Netlify context's pooler user, `/api/health` on production, and one `db-migrate.yml` run from `prod`.

**Where the guard lives.** `scripts/ci/database-target.ts` (a run whose `DIRECT_URL` names another project than `DATABASE_PROJECT_REF` is refused); `scripts/ci/migrate-gate.ts` (a build whose `DATABASE_URL` and `DIRECT_URL` name different projects is refused). The Netlify, mobile and storage settings are outside the repository, so the list above is the guard.

## Related reading

- `docs/prisma/08-cutover-rehearsals.md` and `.claude/skills/schema/references/runbook-cutover.md` for the runs and the steps.
- `docs/deployment/db-split-plan.md` for the split of the two projects.
- `.claude/skills/schema/references/ci-migrations.md` for the workflow, environments and hooks.
- `docs/start-here/12-how-the-database-is-built-and-changed.md` for the whole path in one read, and `docs/deployment/database-environment-facts.md` for the vendor facts behind lessons 4 to 8 and 11.

## Deprecated & Superseded Approaches

- **The build's `.env` from the `ENV_FILE` secret.** The Build job decoded the production settings while it ran pull-request code; it now uses fake values (lesson 7).
- **"Production keeps its project".** The plan of 11 December relied on it for every production setting staying put; the project was recreated instead (lesson 13).
- **Confirming a seed target by host.** It worked while one project served everything. After the split it cannot tell two projects apart, so it is replaced by the project ref (lesson 4).
- **Describing environment required reviewers as available "on paid plans".** `.claude/skills/schema/references/migration-tooling-framework.md` said so. GitHub restricts them to public repositories on Free, Pro and Team. The line is corrected in the same pull request as this page.
