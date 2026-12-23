---
type: explanation
audience: sde1
status: live
last-reviewed: 2026-12-23
---

# From a push to production

This page is for a developer on the first day. It follows one change from your branch to the production site: what runs at each step, how long it takes, what stops a merge, and the steps that no one would guess. Each fact has one owner page, linked where it is used. Why the team works this way is in [how we ship](../team/02-how-we-ship.md). Allow fifteen minutes.

## 1. The words you need

- `dev` is the branch where finished work collects. Netlify serves it at <https://dev.familiarisenow.com>.
- `prod` is what the public sees, at `familiarisenow.com`.
- **CI** is the set of automatic checks that GitHub Actions runs.
- A **pull request** (PR) asks to merge your branch. A **preview** is a temporary copy of the site built from it.
- A **release** is a pull request from `dev` into `prod`.

## 2. The whole path

```mermaid
flowchart TD
  push["Push a branch"] --> pr["Open a pull request into dev and mark it ready"]
  pr --> checks["CI, a preview build and automated reviews"]
  checks --> merge["Merge into dev"]
  merge --> devbuild["Netlify builds dev.familiarisenow.com"]
  merge --> devdb["DB Migrate: the owner approves if there is a new migration"]
  merge --> devnovu["Novu Sync: writes Novu Development by itself"]
  devdb --> devbuild
  devbuild --> release["Release pull request: dev into prod"]
  release --> relchecks["CI runs everything and builds the site"]
  relchecks --> goahead["Merge on the owner's go-ahead"]
  goahead --> proddb["DB Migrate: the owner approves"]
  goahead --> prodnovu["Novu Sync: the owner approves"]
  goahead --> prodbuild["Netlify builds production"]
  proddb --> prodbuild
```

## 3. What runs, and when

The times are what GitHub and Netlify reported on 23 December 2026. A run waits longer when many pull requests are open, because the account runs a limited number of jobs at once.

| You do this                        | What runs                                                                                                                  | About how long                           |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| Push a branch with no pull request | Nothing. CI runs on pushes to `dev`, `staging` and `prod` only, and Netlify builds other branches only for a pull request. | —                                        |
| Open a draft pull request          | CI and CodeRabbit skip it. Netlify still builds a preview.                                                                 | The preview about 5 minutes              |
| Mark it ready, or push to it       | CI (`.github/workflows/ci.yaml`), a Netlify preview, CodeRabbit (once, on `dev` targets) and SonarCloud.                   | CI about 10 minutes, the preview about 5 |
| Merge into `dev`                   | CI again on the merged result, a build of the `dev` site, DB Migrate and Novu Sync.                                        | CI about 10 minutes                      |
| Open a pull request into `prod`    | The release run of CI: the same jobs, plus a full lint, a production build and the comment guard.                          | About 10 minutes                         |
| Merge into `prod`                  | CI on `prod`, the production build, DB Migrate and Novu Sync.                                                              | The last two wait for a person           |

What CI runs depends on what changed. A change to documents only runs the few test suites that read documents. A change to code runs lint and guards, a type check, the unit tests in two parts, and, for the folders that touch the database, the database tests in four parts. The list of those folders is in [the CI decision](../decisions/2026-12-22-ci-parallel-on-free-public-runners.md). A newer push cancels the CI run of the older one, on a pull request and on `dev`.

Before you push, run the same checks on your own machine with `scripts/dev/pre-push-checks.sh <log-dir>`. It takes about 15 minutes.

## 4. What blocks a merge and what only informs

| Signal                                                     | Blocks?                                                                                                                                                          |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TypeScript, Tests & Build`, the one summary check of CI   | Yes, by the team's rule: a red check is never merged past.                                                                                                       |
| An open review thread                                      | Yes. GitHub refuses the merge until every thread is resolved.                                                                                                    |
| A failed preview or production build                       | Yes. It means the change does not build.                                                                                                                         |
| CodeRabbit, SonarCloud and the other automated reviews     | They inform. A finding blocks when it could lose money or data, or let the wrong person in ([how we ship](../team/02-how-we-ship.md#3-when-a-change-may-merge)). |
| The Prettier step and the docs drift guard inside CI       | They inform. They turn nothing red, so read them, or run `npm run format:check` yourself.                                                                        |
| Netlify's warning "built ahead of its schema" on a preview | It informs. Your migration reaches no shared database before the merge.                                                                                          |

GitHub itself requires a pull request and resolved threads on `dev` and `prod`. [How we ship](../team/02-how-we-ship.md#3-when-a-change-may-merge) says which of the rules above a person keeps.

## 5. The two workflows that change something outside the site

A merge can change a database or the notification texts. Both happen in GitHub Actions, never from a laptop and never from the site build.

|                           | DB Migrate (`db-migrate.yml`)                                                              | Novu Sync (`novu-sync.yml`)                                |
| ------------------------- | ------------------------------------------------------------------------------------------ | ---------------------------------------------------------- |
| What it changes           | The Supabase database of that branch.                                                      | The copy of the notification templates that Novu holds.    |
| When it has nothing to do | It ends green and asks nobody.                                                             | It ends green and asks nobody.                             |
| Approval on `dev`         | **The owner**, in `database-dev`.                                                          | None.                                                      |
| Approval on `prod`        | **The owner**, in `database-production`.                                                   | One reviewer, in `novu-production`.                        |
| How it works              | It applies the migration folders that the database does not have yet, once each, in order. | It makes Novu match the templates in the code, every time. |

**The difference matters.** Prisma migrations are a history. Each folder runs once, the database remembers that it ran, and nothing undoes it: a dropped column takes its data with it. That is why even `dev`, which everyone shares, waits for a person. The Novu sync has no history. It compares the code with what Novu holds and writes the difference, so it can be run again at any time and it undoes a change made by hand in the Novu dashboard. That is why Development writes by itself. The one step it cannot take back is deleting a workflow, so it deletes only the ones a run names.

### Approving a run

1. Open **Actions**, then **DB Migrate** or **Novu Sync**, then the run that says it is waiting.
2. Read the summary. Novu Sync lists there what would change.
3. Click **Review deployments**, tick the environment, then **Approve and deploy**. **Reject** writes nothing and turns the run red.

### The order at a release

1. Approve Novu Sync first, without waiting for anything. An event can be new to the Novu workflow that now receives it, and Novu accepts such a bell with no text and drops it, so the templates must be there before the new code.
2. Then approve DB Migrate. The production build refuses while a migration is pending, and DB Migrate starts a new build when it finishes. A release with no migration has nothing holding its build back, so step 1 cannot wait.

A migration folder ending `_contract` drops or renames something. A run that a merge starts never applies one: it ends **green**, with a notice, and nothing is applied. The owner then starts DB Migrate by hand and types the folder names into `migration` ([how a migration reaches each database](./12-how-the-database-is-built-and-changed.md#5-how-a-migration-reaches-each-database)).

### When a run is red

- **DB Migrate** is never retried by itself. Read the log first. For a migration that failed part way, follow "When a migration fails" in [the cutover runbook](../../.claude/skills/schema/references/runbook-cutover.md). Then start a new run by hand.
- **Novu Sync**: start a new run by hand. Do not click **Re-run**, which writes the templates of the old commit. `NOVU_..._KEY is not set` means the key is not in that environment. A run that stops at the plan's workflow limit says so. All cases are in [how the Novu templates reach Novu](../notifications/07-template-sync.md#when-a-run-fails).

## 6. Checks that run on a clock

| Workflow                    | When    | What it tells you                                                                                                          |
| --------------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------- |
| DB Live Drift               | Daily   | The dev database does not match `dev`: it was changed outside a migration, or a merged migration still waits for approval. |
| Supply-Chain Security Audit | Mondays | A new security advisory affects a production dependency.                                                                   |
| Cron Heartbeat              | Daily   | One of the two above has stopped starting.                                                                                 |

A failure reports to Slack when its webhook is set and to Sentry otherwise (`scripts/ci/notify-ops-failure.sh`). GitHub also emails whoever last changed the schedule. A passing Cron Heartbeat pings Better Stack, which pages when the pings stop.

The background jobs of the product (payments, emails, reminders) are **not** GitHub workflows. A Netlify function calls them every five minutes, and they have their own watchers: see [how we know a job did not run](./08-how-we-know-a-job-did-not-run.md).

## 7. The steps nobody would guess

Read the linked page before you act. This list only tells you that the step exists.

- **A secret belongs to one GitHub environment.** A job sees the secrets of its own environment only, plus the repository's. A key saved in `database-dev` is invisible to Novu Sync. There are four environments: `database-dev`, `database-production`, `novu-development` and `novu-production`. See [the required secrets](../enterprise/50-operations/07-required-secrets.md) and [what the owner sets up once](../notifications/07-template-sync.md#what-the-owner-sets-up-once).
- **A missing environment is created with no protection** the first time a run names it, so check that the reviewer is there ([same page](../notifications/07-template-sync.md#what-the-owner-sets-up-once)).
- **Stream is configured by script, outside any merge.** Changing the intended settings in the code changes nothing until somebody runs the scripts under `scripts/stream/`, first without `--apply`. A daily job reports the difference ([operator runbook](../stream/02-setup-configuration.md#production-operator-cutover--verification-runbook)).
- **Email to outsiders is held until launch.** Unless `EMAIL_DELIVERY_MODE` is `live`, mail to a domain that is not ours or on the allowlist is stored and not sent ([the delivery guard](../email/README.md#5-pre-launch-delivery-guard-email_delivery_mode--dns-authentication)).
- **Scheduled jobs can be switched off without a deploy.** One Redis key, `ops:active_cron_platform`, stops the ticker. It is paused before launch ([the pause decision](../decisions/2026-11-06-pause-scheduled-jobs-prelaunch.md)).
- **Sign in to the dev site at <https://dev.familiarisenow.com>.** Off production, a build sends its sign-in calls to the one address it was built for, so another address of the same deploy does not sign you in ([Netlify facts](../deployment/database-environment-facts.md#2-netlify)).
- **Your local `.env` points at the shared dev database.** What you write there, others see. Previews also share some vendor accounts with production ([the environment split](./10-environment-split.md)).
- **Test accounts come from the seed**, and only the owner runs it. Which account to use is in [the environment split](./10-environment-split.md#4-which-qa-account-to-use-for-what) and [the mock credentials](../team/mock-credentials.md).
- **A new database needs its time zone set to UTC by hand** ([go-live checklist, Part 7](../finance/70-operations/07-go-live-checklist.md#part-7-a-new-database-or-supabase-project)).
- **Resend and Novu have plan limits**, and development traffic counts against them ([Resend](../../.claude/skills/billing-guardrails/references/resend.md), [Novu](../../.claude/skills/billing-guardrails/references/novu.md)).

## 8. Which test runner a new test uses

A new unit test is a **Vitest** test, in a file named `*.vt.test.ts` or `*.vt.test.tsx` under `__tests__/`. A test that needs a real Postgres is named `*.db.test.ts` and still runs under Jest. Older unit tests run under Jest until they are converted, so CI runs both. CI fails a pull request into `dev` that raises the number of Jest test files, not counting the database tests ([Jest to Vitest](../testing/jest-to-vitest.md)).

## 9. Where in code

- `.github/workflows/ci.yaml`: every check on a pull request.
- `.github/workflows/db-migrate.yml` and `.github/workflows/novu-sync.yml`: the two workflows that write outside the site.
- `.github/workflows/db-live-drift.yml`, `.github/workflows/security-audit.yml` and `.github/workflows/cron-heartbeat.yml`: the scheduled checks.
- `.github/workflows/load-gate.yml` and `.github/workflows/load-test.yml`: load tests, started by hand only.
- `netlify.toml`: the build command, which first asks `scripts/ci/migrate-gate.ts` whether a migration is pending.

## Deprecated & Superseded Approaches

- **A second release workflow, `Release checks`**, repeated the type check, the lint and part of the tests on pull requests into `prod`. The release run of CI is now the only one.
- **Running the Novu sync by hand at each release.** The workflow replaced it.
