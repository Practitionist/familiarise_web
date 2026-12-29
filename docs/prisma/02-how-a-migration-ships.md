---
title: How a migration ships
type: explanation
audience: engineers merging a schema change, and the owner approving it
status: live
last-reviewed: 2026-12-29
---

# How a migration ships

What must pass before a migration reaches the dev project and production? This page follows a folder from the merge to the rebuilt site, with the rule at each stop and the reason for it. The words folder, expand, contract and run are defined in [writing a schema change](01-migrations-guide.md#1-four-words), which also covers the pull request. A refusal or a failure is [when a migration or build fails](05-when-a-migration-or-build-fails.md). The plain-words overview is [how the database is built and changed](../start-here/12-how-the-database-is-built-and-changed.md).

## 1. The path

Look for the two waits: the build is refused until the run has finished, and the run waits for the owner.

```mermaid
sequenceDiagram
  accTitle: From merge to rebuilt site
  accDescr: A push starts a run and a build. The build is refused while a folder is pending. Preflight decides whether to ask for approval. After approval the run checks the database, applies the folders, checks the objects and fires the build hook, and the new build passes.
  participant G as Merge to dev or prod
  participant P as Preflight job
  participant O as Owner
  participant M as Migrate job
  participant D as Database
  participant N as Netlify
  G->>P: the push starts a run
  G->>N: the push starts a build
  N->>D: migrate status
  N->>N: refused, a folder is pending
  P->>O: ask for approval
  O->>M: approve
  M->>D: right project, history, gate
  M->>D: migrate deploy, migrate status
  M->>D: object check
  M->>N: fire the build hook
  N->>D: migrate status
  N->>N: nothing pending, build
```

Before the merge, `.github/workflows/ci.yaml` has checked the folder. Its closing job, `TypeScript, Tests & Build`, passes only when each of these jobs that applies did:

| Job in `ci.yaml`        | What it proves about a migration                                                                                                                                                         |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `db-tests`, every shard | All folders build an empty Postgres 17, and the database tests pass on it                                                                                                                |
| `db-tests`, first shard | The history gate (`check-migrations.ts`) and the object check (`check-db-sidecars.ts`), both reading `prisma/migrations`                                                                 |
| `guards`                | On a pull request, Squawk finds no statement that scans or rewrites a table under a lock                                                                                                 |
| `unit-tests`            | `__tests__/db/migration-gates.test.ts` pins what the history gate and the migration gate refuse, and `__tests__/schema/row-level-security.test.ts` pins row-level security on each table |
| `build`, on releases    | The site prerenders against a throwaway database built from the pull request's own folders                                                                                               |

The reviewer reads what replaces an existing rule: the new predicate of a constraint and the new body of a function.

## 2. What starts a run, and how preflight ends it

Every push to `dev` or `prod` starts `.github/workflows/db-migrate.yml`, whatever it changed. The preflight job holds no database secret. It finds the **last migrated commit**: the head of the newest successful run on this branch that migrated, or that had nothing to migrate since such a run.

```mermaid
flowchart TD
  accTitle: How preflight ends
  accDescr: A run from another branch or without a migration history fails. A push with no migration change since the last migrated commit ends. A push with a contract folder added since then ends with a notice. Everything else, and every hand-started run, asks for approval.
  S{"prod or dev, with<br/>migration_lock.toml?"} -->|no| X["The run fails"]
  S -->|yes| H{"Started by<br/>a push?"}
  H -->|"no, by hand"| A["Approval:<br/>ask the owner"]
  H -->|yes| C{"prisma/migrations<br/>changed since the last<br/>migrated commit?"}
  C -->|no| N["Nothing to migrate,<br/>the run ends"]
  C -->|"yes, or<br/>cannot tell"| K{"_contract folder<br/>added since then?"}
  K -->|yes| W["Pending contract,<br/>the run ends<br/>with a notice"]
  K -->|no| A
```

| End                | What the owner sees                                      | What is written                                | What comes next                                      |
| ------------------ | -------------------------------------------------------- | ---------------------------------------------- | ---------------------------------------------------- |
| Nothing to migrate | A green run and no request                               | Nothing. The commit counts as migrated         | Nothing                                              |
| Pending contract   | A green run whose notice names the folders and the input | Nothing. The commit does not count as migrated | The owner starts the run by hand, section 5          |
| Approval           | A request in the branch's environment                    | Nothing until it is approved, then section 3   | A rejected request fails the run and applies nothing |

- **When it cannot tell, it asks.** Preflight ends a push with nothing to migrate only when the last migrated commit is an ancestor of the pushed one and `git diff` shows no change. No such commit among the newest 100 successful runs, a rewritten history or a failed git command go on to the next question.
- **The contract check then covers only the pushed commit,** and its notice asks for every other pending contract too. One that an earlier push left behind reaches the migration gate, which refuses it after the approval and names the input to use.
- **One run applies everything pending at its commit.** `migrate deploy` takes every folder that the commit holds and the database lacks.
- **Runs on one branch wait in line.** They share the group `db-migrate-<branch>`, none cancels another, and a run that waits for approval holds the group. Each later run looks again when its turn comes. One with nothing left ends without asking, and one with further folders asks for its own approval. After you reject a run, cancel the ones behind it that you will not approve: they find the same folders.

Start a run by hand (Actions, DB Migrate, on the branch) to apply a contract, to retry a run that failed or was rejected, or when a push started none. A push made with a workflow's own token starts no workflow.

## 3. The approval and the steps after it

The migrate job runs in the branch's GitHub environment, which holds the owner as required reviewer and its own copy of three settings.

| Environment           | Branch | Database           | Settings                                                                           |
| --------------------- | ------ | ------------------ | ---------------------------------------------------------------------------------- |
| `database-dev`        | `dev`  | `familiarise-dev`  | Secrets `DIRECT_URL` and `NETLIFY_BUILD_HOOK_URL`, variable `DATABASE_PROJECT_REF` |
| `database-production` | `prod` | `familiarise-prod` | The same three names, with production's values                                     |

`DIRECT_URL` is Supabase's session pooler on port 5432: GitHub's runners reach only IPv4 addresses, and schema changes need session mode. Dependencies are installed with `--ignore-scripts`, so no package's install script runs beside the secret.

The steps run in this order, and a failed one stops the job:

| Step                                              | It refuses                                                                                                                                                                                             |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Right project (`wrongProject()`)                  | A `DIRECT_URL` that names another project than `DATABASE_PROJECT_REF`, or another database than `postgres`                                                                                             |
| Applied folders unchanged (`check-migrations.ts`) | A folder edited or deleted since the last migrated commit. `migrate deploy` ignores such an edit, so without this step the files and the database would disagree                                       |
| Migration gate (`migrate-gate.ts`)                | A migration recorded as failed; a pending contract that the input does not name; a name in the input that is not a pending contract; a database with tables but no history; an answer it does not know |
| `migrate deploy`, then `migrate status`           | A statement that fails, and anything still pending or failed afterwards                                                                                                                                |
| Object check (`check-db-sidecars.ts`)             | A constraint, index, trigger, view or function that the history leaves in place and the database lacks, and a session, role or database time zone that is not UTC                                      |
| Build hook                                        | A missing hook                                                                                                                                                                                         |

- **The migration gate reads Prisma's printed words,** because exit code 1 means pending, failed or unreachable alike. After a Prisma upgrade, check the strings in `judgeStatus()`.
- **"No pending migrations" does not prove that anything was applied.** Prisma prints it for a checkout with no folders too. The object check is the proof, so run `npm run db:check` after any deploy done by hand.
- **Nothing is retried automatically.** A person recovers a failure, and a failed migrate job sends an alert to Slack and Sentry, where their secrets are set (`notify-ops-failure.sh`).

## 4. The build waits for the database

Netlify's build command (`netlify.toml`) runs `migrate-gate.ts --build` first. It is a read-only `migrate status`. The site therefore never runs code that expects a column the database lacks, and until the hook fires it keeps serving its previous build.

| Netlify context                 | When a migration is pending or failed                                                                                    |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `production`                    | The build is refused                                                                                                     |
| `branch-deploy`, which is `dev` | The build is refused                                                                                                     |
| `deploy-preview`                | A loud warning, then the build, also when the status cannot be read. Pages that read the new schema fail on that preview |
| Any other or none               | The build is refused                                                                                                     |

In every context the build is also refused when the checkout has no `prisma/migrations/migration_lock.toml`, or when `DATABASE_URL`, which the app reads, and `DIRECT_URL`, which this check reads, name different databases. So every context needs both variables. A second host that serves traffic must run the same step before it serves production.

A refused build after a merge with a folder is the system working. Approve the run; do not retry the build or edit the gate. Between the run and the rebuild, the previous build writes to the new schema for a few minutes, which is why [an ordinary folder must accept every row it writes](01-migrations-guide.md#42-constraints-and-enum-values).

### 4.1 A preview branch for each schema pull request (planned)

Not built. A pull request that changes `prisma/migrations` would get its own Supabase branch, built from its folders and the seed and read only by its deploy preview. Other previews keep reading the dev project.

- **The parent is always the dev project,** never production, so a branch cannot reach production data. Long-lived branches stay rejected.
- **At most 5 at once.** A build that needs a sixth fails and names the five. This limit and the 7 days exist because Supabase's Spend Cap does not cover branches.
- **Its two addresses go with it.** Netlify uses a value stored for a Git branch before the one for previews, so a value left behind would send later builds of that Git branch to a database that is gone.
- **Whether a pull request has a folder is read from GitHub,** which lists at most 3,000 changed files. A full list counts as yes.
- **The branch's password is never logged.**
- **Deleted when the pull request closes, and after 7 days in any case.** A daily job in `lib/cron/cleanup-registry.ts` catches what the close missed, such as a pull request from a fork, whose workflow holds no secrets. The next build of an open pull request makes the branch again.
- **A later push applies the new folders and does not seed again,** so the rows on the screen stay. If a push edits a folder the branch already applied, the branch is deleted and made again.
- **The preview is built twice the first time.** A Netlify build cannot set a variable for the functions it deploys, so it stores the branch's URLs for that Git branch, starts a second build and stops with an error on purpose. No preview is then published against the dev project.
- The daily ops digest lists the open branches with their age.

One branch made by hand comes first, to learn what the vendors' documentation leaves open: whether a branch made through the API starts empty, its pooler address, whether it pauses or disappears by itself, which permissions the token needs, and whether a build started through Netlify's API stays that pull request's deploy preview.

## 5. Contract folders

**A contract is applied only by a run that a person starts and that names it.** The input `migration` takes the exact folder names, separated by commas, and must name every pending contract, because `migrate deploy` applies all of them. An empty input applies expand folders only. The named run applies the other pending folders too.

While a contract is pending, every run without its name and every `production` and `branch-deploy` build on that database is refused, ordinary folders merged later included. **So merge a contract pull request only when the owner is ready to start the run.**

**Example** (the times are illustrative):

| Monday, IST | What happens                                                                                          | State afterwards                                   |
| ----------- | ----------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| 11:00       | `20261224040000_rename_retired_words_contract` merges into `dev`                                      | The build is refused. The run ends with a notice   |
| 11:20       | `20261226183001_class_room_lock`, an ordinary folder, merges                                          | The same again: the contract is still in range     |
| 11:30       | The owner starts DB Migrate on `dev` with `20261224040000_rename_retired_words_contract` as the input | The run waits for approval                         |
| 11:32       | The owner approves                                                                                    | Both folders are applied and the hook fires        |
| 11:36       | The rebuilt site goes live                                                                            | Until now `dev` served the build from before 11:00 |

**What if** the input is left empty at 11:30? The gate refuses after the approval, applies nothing and prints the input to use. **What if** production is next? Nothing carries over: the release into `prod` starts its own run, with its own approval and, for the contract, its own named start.

## 6. After it has shipped

`.github/workflows/db-live-drift.yml` compares the dev project with `dev` once a day, read-only. `check-db-live-drift.ts` asks `prisma migrate diff` what separates the database from `prisma/schema.prisma`, and accepts only the drops of the `NULLS NOT DISTINCT` unique indexes that the schema cannot declare. The object check runs beside it. A finding means that something changed the database outside a folder. The fix is a new folder, never a change by hand.

Claude Code may read any project through Supabase's tools and change data on the dev project. A schema change there waits for the owner's approval in the session (`.claude/hooks/supabase-sql-gate.ts`), is for an emergency only, and is written as a folder in the same pull request (`prisma/AGENTS.md`).

## 7. Decisions

### Why the database goes first and the build waits

**Decided** 8 December 2026 by the owner. **Enforced by** `buildAction()` in `scripts/ci/migrate-gate.ts`.

Production and `dev` serve people, so their code must match their database. A preview is different: its own folder is applied only after the merge, so refusing it would mean that no schema pull request could be previewed.

| Considered                                           | Why not                                         |
| ---------------------------------------------------- | ----------------------------------------------- |
| Refuse every build while a folder is pending         | It would block every preview of a schema change |
| Skip the check when `migration_lock.toml` is missing | Deleting one file would switch the gate off     |

### Why every push starts a run

**Decided** 14 December 2026. **Enforced by** the trigger of `db-migrate.yml` and its preflight job.

The approval is the one step that needs a person. The preflight job reads the whole history and decides whether to ask for it.

| Considered                              | Why not                                                                                         |
| --------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Start every run by hand                 | After each merge the owner had to open Actions, pick the branch and start it, then approve it   |
| A `paths` filter on `prisma/migrations` | GitHub compares only a large diff's first files with it, so a release could start no run at all |

### Why each database has an environment with an approval

**Decided** 8 December 2026 by the owner. **Enforced by** the two GitHub environments and the right-project step.

A production run then rebuilds production and not `dev`, and each approval is recorded against its database. Two facts about GitHub bind this design:

- **Required reviewers need a public repository** on GitHub's Free, Pro and Team plans. Before the repository could become private, another approval step would have to exist.
- **An environment secret falls back to the repository secret of the same name.** The repository's `DIRECT_URL` names the dev project, so the run compares the project in the URL with `DATABASE_PROJECT_REF` before it does anything else. Never set that variable for the whole repository.

| Considered                                   | Why not                                                                                  |
| -------------------------------------------- | ---------------------------------------------------------------------------------------- |
| One database secret for both branches        | A production migration would not rebuild production                                      |
| Hand-started runs without environments       | There is no approval step, and the only record is the run's log                          |
| Look for the project ref anywhere in the URL | Another project's URL with the ref in its password passed. The URL is now parsed instead |

**Look again when** the repository is to become private.

### Why the history gate reads the SQL

**Decided** 8 December 2026 by the owner, extended on 11 December. **Enforced by** `lintHistory()` in `scripts/ci/check-migrations.ts` and by Squawk.

A run started by a merge applies only expand folders, so "expand" must be a fact and not a promise in a folder's name. In the first draft, a dropped column in an ordinary folder passed every check. The gate now reads each statement, and four readings are deliberate:

- `DROP NOT NULL` is allowed. It relaxes a rule, and it is the first step of removing a column.
- A drop of a constraint, index, trigger, view, function or policy is allowed when the same file creates that name again, for a constraint, trigger or policy on the same table. That is a replacement. A dropped table, column or type is always a contract.
- A `DO` block runs at once, so its body is read like the file's own statements. Comments and quoted text do not count as SQL.
- A `MERGE` that updates or deletes is always a contract, because its conditions can match every row.

| Considered                                        | Why not                                                                                                   |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Trust the `_contract` suffix alone                | The SQL inside an ordinary folder was never read                                                          |
| Squawk for every rule                             | It does not know `_contract` folders, and it runs on pull requests only                                   |
| pgfence, for compatibility or for locks           | A young tool with one maintainer, and Squawk accepted this repository's file shape at once                |
| Squawk on every folder in the history             | An applied folder cannot be edited, so a new rule in a later version would fail files that nobody may fix |
| Squawk as a GitHub Action or a downloaded binary  | The npm package needs neither, and the lockfile's checksum covers it                                      |
| Compare with a fixed branch such as `origin/prod` | Every folder already on `dev` would count as new, so an edit to one would pass                            |
| Leave the commit to compare with optional in CI   | The script then skipped the check without a word. Now it fails without one                                |

## Where in code

- `.github/workflows/db-migrate.yml`, `db-live-drift.yml` and `ci.yaml`; the build command in `netlify.toml`.
- `scripts/ci/pending-contracts.ts`, `migrate-gate.ts`, `check-migrations.ts`, `check-db-sidecars.ts`, `check-db-live-drift.ts`, `database-target.ts`, `notify-ops-failure.sh`.
- Tests: `__tests__/db/migration-gates.test.ts`, `pending-contracts.test.ts`, `database-target.test.ts`, `migration-history-objects.test.ts`, `squawk.test.ts`.
- Step-by-step wiring for agents: `.claude/skills/schema/references/ci-migrations.md`.

## Deprecated & Superseded Approaches

- **A migration run started only by hand.** A push starts it since 14 December 2026.
- **An object check that read `prisma/sql/`.** It reads `prisma/migrations`, and `prisma/sql/` is frozen.
- **Marking a folder as applied by hand on a hosted project.** `migrate deploy` built both databases from empty.
- **A gate that asked the shared database for a pull request's columns,** and the push guard with its `known-drift.json` list. Both went with `db push`.
- **A release build in CI that read the dev project.** It builds its own database.
