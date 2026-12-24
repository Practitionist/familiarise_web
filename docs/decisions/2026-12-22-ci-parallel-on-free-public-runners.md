# ADR: CI in parallel jobs on free public runners

- **Status**: Accepted (owner decision, 2026-12-22)
- **Date**: 2026-12-22
- **Author**: Platform engineering
- **Related**: `.github/workflows/ci.yaml`, issues #3180 and #3112, [GitHub Actions billing reference](../../.claude/skills/billing-guardrails/references/github-actions.md)

## Context

The repository is public on purpose. Standard GitHub-hosted runners are free in public repositories and have 4 CPUs and 16 GB, against 2 CPUs and 8 GB in private ones. Larger runners are still billed. The earlier rules rationed minutes: one job did everything in sequence, a schema or money pull request into `dev` took 25 to 60 minutes, and the database tier ran only for database paths.

## Decision

| Job           | Runs                                                                           |
| ------------- | ------------------------------------------------------------------------------ |
| `changes`     | Always. Picks the base, whether this is code and needs the database.           |
| `docs-guards` | Docs-only changes. The suites that read docs, hooks or prompts.                |
| `guards`      | Code. Lint, format, static guards, migration lock-risk lint.                   |
| `typecheck`   | Code. Cold `tsc --noEmit`.                                                     |
| `unit-tests`  | Code. The whole unit suite in 2 shards.                                        |
| `db-tests`    | When `changes` says so. 4 shards, each with its own Postgres 17.               |
| `build`       | Release runs only (PRs into `prod`, pushes to `staging` or `prod`).            |
| `e2e`         | Code. Browser journeys ([Playwright](../testing/playwright.md)); not required. |
| required      | `TypeScript, Tests & Build`: passes only when every applicable passed.         |

- The database tier runs for changes under `prisma/`, `__tests__/db/`, `lib/`, `utils/`, `schemas/`, `actions/`, `jobs/`, `scripts/`, `app/api/`, the Vitest, TypeScript and package config, the workflow and its composite actions. The database suites import most of `lib/` and `utils/`, so a narrower list would let a change that breaks them pass.
- One workflow checks a pull request into `prod`. The separate `Release checks` workflow repeated the type check, the lint and part of the unit suite, and is removed. Its comment archaeology guard runs in `guards`, or in `docs-guards` for a docs-only change, on pull requests into `prod` and on manual runs. Cron job coverage needs no step of its own: `npm run build` runs it in the `build` job, and `__tests__/maintenance/cleanup-job-scheduler-drift.test.ts` asserts it on every code run.
- The Knip report and the race condition workflow, both switched off since 18 October 2026, are removed. Knip goes with its config and npm script. The race harness stays: `npm run test:race`, run by hand.
- The workflow has no path filter, so the required check reports on every pull request. A change only under `docs/`, `.claude/`, `prompts/` or in `.md` files is docs-only, except the required-secrets manifest.
- A newer push to `dev` cancels the queued or running CI run of the push before it, as a newer commit does on a pull request. Runs on `staging` and `prod`, and every other workflow (DB Migrate, deploys), are not cancelled. A manual or re-run `dev` run has its own group.
- So a push to `dev` compares with the last `dev` commit whose push run succeeded, not with its own predecessor (`scripts/ci/last-green-base.sh`, which needs `actions: read`). That range picks the jobs, the files that are linted and the base of the migration history gate, so a docs-only push cannot hide untested code. When no such commit can be found or read, everything runs and the history gate compares with the previous tip.
- While merges arrive faster than a run finishes, `dev` gets no finished run; the next one covers them all.
- One Vitest worker per database. Shards never share one.
- A shard is meant to finish in under 10 minutes. Add a shard when one gets close.
- A pull request runs at most 9 jobs at once, 10 on a release run. The account limit is 20 on Free, 40 on Pro and 60 on Team.
- Dependabot pull requests run the same jobs. No job reads a secret, so their read-only, secretless token is enough. Skipping them let the required check pass with nothing tested. `build` still skips Dependabot, so a release run by it fails the required check.
- A fork pull request gets no secret and no write token. Every job is skipped and the required check fails.
- No `ci.yaml` job reads a secret. `build` runs pull-request code, so it gets fake values from its `env:` block and a throwaway database. A prerender that needs a vendor gets a `.invalid` host that never resolves. No application guard is relaxed for the build.

## Why the build uses fake values

The release build used to decode `ENV_FILE`, the production settings and keys, into `.env` while it ran the pull request's code, and the logs of a public repository are public. `next build` only needs the variables that the modules it imports refuse to load without, so nothing real belongs there. The job's values name no host, so a later move away from Netlify changes nothing here.

## If the repository becomes private again

Minutes are billed again and the runner halves. Set the Actions budget with stop-usage first, then cut in this order:

1. Run the database tier only for `prisma/`, `__tests__/db/` and the money, booking and job folders.
2. Run only changed-file tests (`vitest run --changed`) on pull requests into `dev`, and the whole suite on release runs.
3. Merge `guards` and `typecheck` into one job, and run the database tier in one shard, so setup is paid once.
4. Lower the type check heap to 6144.

## Deprecated & Superseded Approaches

- [CI on GitHub-hosted runners with cuts](2026-10-31-ci-on-github-hosted-with-cuts.md): one `checks` job on changed files and a spend cap.
- [CI before and at launch](2026-11-07-ci-before-and-at-launch.md): CI off before launch and rejection of a public repository.
- Every push to `dev` keeping its own run, so that old commits queued ahead of pull requests.
- A second `Release checks` workflow on pull requests into `prod`.
- The `db-reset` pull request label and the rehearsal database secrets: no job reads them.
