# GitHub Actions

## 1. Plan and limits

The repository is `Practitionist/familiarise_web`, a public repository owned by an organisation. Standard GitHub-hosted runners are free and unlimited in public repositories, with 4 CPUs and 16 GB on `ubuntu-latest` ([billing](https://docs.github.com/en/billing/concepts/product-billing/github-actions), [runners](https://docs.github.com/en/actions/reference/runners/github-hosted-runners), VERIFIED 2026-12-22). Larger runners are billed even in a public repository. The limit that bites is concurrency: 20 jobs at once on Free, 40 on Pro, 60 on Team ([limits](https://docs.github.com/en/actions/reference/limits), VERIFIED 2026-12-22); the organisation plan is not recorded in the repo. If the repository becomes private again, included minutes are 2,000 a month on Free and 3,000 on Pro and Team, Linux 2-core x64 costs $0.006 a minute, and the runner has 2 CPUs and 8 GB.

## 2. What causes surprise bills or outages

- Included minutes exhausted with no payment method or a zero budget: usage is blocked, so every workflow, including required CI checks, stops. This happened on 2026-10-17 (INFERRED from the owner report). The docs page says blocking applies when there is no valid payment method; it does not state what a $0 budget does, so treat a $0 budget as blocking.
- Runner multipliers: macOS and Windows minutes count at higher multiples than Linux and larger runners bill per minute from the first minute. Every workflow here uses `ubuntu-latest`, which is the cheapest class.
- Artifact and cache storage count against the same shared quota as Packages.
- Scheduled workflows run on the default branch and bill like any other run, including runs that fail in seconds; GitHub may delay or skip schedules under load, so a schedule is never a latency guarantee.
- Superseded runs keep billing unless a `concurrency` group cancels them.

## 3. Exposure in this repo

- `.github/workflows/ci.yaml` runs on push to `dev`, `staging` and `prod`, and on pull requests to those and `feat/**`, in parallel jobs: path pick (or, for a docs-only change, only the suites that read docs), lint and guards, cold type check, two unit shards, four database shards, and Build on release runs. Its `concurrency` group cancels superseded pull-request and `dev` push runs (a `dev` run covers everything since the last one that succeeded), and every job has `timeout-minutes`. The type check runs with an 8 GB heap (it peaks near 6 GB); a private repository's runner would need 6 GB again.
- `.github/workflows/release-checks.yml` is a slim second gate on pull requests into `prod`. `Knip (report-only)` and `Race Condition Tests` are `disabled_manually` (read 2026-12-22 with `gh api repos/Practitionist/familiarise_web/actions/workflows`). Decision and what to cut if the repository becomes private: [CI in parallel jobs](../../../../docs/decisions/2026-12-22-ci-parallel-on-free-public-runners.md).
- Public repository: logs, job summaries and artifacts are readable by others, so no step prints a secret, a connection string or customer data.
- Scheduled workflows: `.github/workflows/cron-heartbeat.yml`, `.github/workflows/db-live-drift.yml`, and `.github/workflows/security-audit.yml`. `cron-heartbeat.yml` watches only the other Actions-scheduled workflows (`scripts/ci/check-cron-heartbeat.ts`); it is not a runtime watchdog, so it stops with Actions and must never be the only watcher of a runtime job. Its only application secret beyond the failure notifier is `BETTERSTACK_ACTIONS_HEARTBEAT_URL`: a passing check pings that Better Stack heartbeat with one 10-second `curl`, so a stopped Actions clock pages from outside Actions. Runtime jobs are watched from outside Actions by `/api/health/jobs`, the ticker heartbeat and the daily `ops-digest`, and the scheduling invariants run in `npm run build` (`checkJobCoverage`, `lib/cron/job-coverage.ts`), so none of them needs Actions minutes. No workflow schedules a registry job: the former fleet workflows (`cron-intra-day.yml`, `cron-daily.yml`, `cron-weekly.yml`) are deleted and every job runs on `netlify/functions/cron-tick.mts`.
- Artifacts: `.github/workflows/load-gate.yml` and `.github/workflows/race-condition-tests.yml` keep artifacts 7 days (`retention-days: 7`); keep any new upload at 7 or fewer.
- `.github/workflows/load-gate.yml` and `.github/workflows/load-test.yml` are `workflow_dispatch` only; keep them manual. `.github/workflows/race-condition-tests.yml` is manual plus automatic on pushes to `prod`.

## 4. Guardrails to set

- Keep the Actions budget with stop-usage on: it costs nothing while the repository is public and caps a larger-runner mistake.
- Never set `runs-on` to a larger runner label.
- Every new workflow needs `timeout-minutes` and a `concurrency` group; scheduled workflows need `cancel-in-progress: false` only when overlapping runs are unsafe.
- Do not add a schedule for work the Netlify ticker already does.

## 5. Monitor

```bash
gh api /organizations/Practitionist/settings/billing/usage --jq '.usageItems[] | select((.product|ascii_downcase)=="actions") | {sku, quantity, netAmount}'
gh run list --limit 50 --json workflowName,conclusion,createdAt,updatedAt
```

If the billing endpoint returns 404 for your token, use Settings, Billing and licensing, Usage in the web console. GitHub API rate limit is shared across tools (5,000 an hour); check `gh api rate_limit` before loops.
