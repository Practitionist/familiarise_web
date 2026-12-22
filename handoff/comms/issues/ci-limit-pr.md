## What

Two limits in the pull-request checks were cutting off runs in which nothing was wrong:

1. The checks job ("Lint, TypeScript & guards") gets a 60-minute limit; it had 40.
2. The type check gets an 8 GB heap; it had 6 GB. The release type check in `release-checks.yml` gets the same value.

## Why

**Time.** A pull request into `dev` that changes `prisma/` runs the whole database tier (20 to 23 minutes) and the whole jest suite inside this one job. That is 37 to 41 minutes on a normal run.

**Memory.** The type check now peaks at about 6 GB. On #3604's re-run it exited 134 with "JavaScript heap out of memory" at 6,015 MB; the same head had passed the type check in the run before.

| Pull request head | What happened on 18 December |
|---|---|
| #3588 `85b7cf77b` | finished in 37 minutes |
| #3602 `a715541f3` | cancelled at 40 minutes with 2,031 suites passed and none failed; passed on a re-run |
| #3604 `ebfb4cb0d`, first run | cancelled at 40 minutes, 0.06 s after the last step printed 2,175 of 2,175 suites passed |
| #3604 `ebfb4cb0d`, re-run | database tier passed (301 of 301 suites); the type check ran out of memory at the 6 GB heap limit |

Each cut-off costs another full run and leaves a red check on a head whose tests all passed.

## Changes

- `.github/workflows/ci.yaml`: `timeout-minutes: 60` on the `checks` job; `--max-old-space-size=8192` on its type check; comments say why.
- `.github/workflows/release-checks.yml`: the same heap on its type check, so the two stay one rule.
- `.claude/skills/billing-guardrails/references/github-actions.md`: the sentence that states the job limits, and the heap.

The hosted Linux runner has 4 CPUs and 16 GB of memory while the repository is public ([GitHub's runner reference](https://docs.github.com/en/actions/reference/runners/github-hosted-runners)). The comments say that a private repository's runner (7 to 8 GB) would need the 6 GB heap again. The release build's 5 GB heap is unchanged.

## Decisions

- The owner chose "raise the limit to 60" over splitting the database tier into its own job or leaving the limit.
- The heap change was not put to the owner first. It was found after that answer, on the next run, and is the same kind of limit.

## Not verified

- A run longer than 40 minutes completing under the new limit, and a type check above 6 GB completing under the new heap: this pull request changes no code, so its own run is small. #3604 will be the first run that exercises both.
- The release workflow, which runs only on pull requests into `prod`.

Part of #3583

🤖 Generated with [Claude Code](https://claude.com/claude-code)
