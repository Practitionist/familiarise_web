# Restart note, 17 December (read with `_common-rules.md`; both bind)

You were stopped mid-run by a model rate limit on 16 December. Your worktree is clean and your commits are intact; nothing else touched your branch. Carry on from where you stopped. What changed while you were away:

1. **The container restarted.** Docker is running again and `postgres:17` is cached. The Prisma client in the shared `node_modules` was regenerated from `dev`. Seven builders share it and several branches have different schemas, so a client generated for one branch is wrong for another. Therefore: run your checks ONLY through the pre-push script copy (it regenerates the client, then runs `tsc`, lint, format and the whole suite inside ONE hold of the lock) and through `scripts/dev/db-tier-local.sh` (it regenerates for its own worktree first). Never run a bare `tsc` or whole-suite `jest` after a separate `prisma generate`: another builder may have regenerated in between. Lock usage is unchanged (`flock /tmp/fw-heavy.lock …`, with `FW_HEAVY_LOCK=/tmp/fw-heavy.lockdir` for the two repo scripts). Expect to wait for the lock.
2. **`dev` is at `368c5470c`** (#3563 login-code retry and #3561 Novu fixes merged on 16 December). `git fetch origin dev` and merge it (no rebase) before your final checks, and again right before you push if it moved.
3. **Other people's open PRs overlap this work. Never push to, rebase, comment on or otherwise touch their branches.** Before you push, test-merge your head against each of them and report any conflict it WOULD create (you do not resolve it now; whoever merges second resolves):
   ```
   for n in 3600 3590 3595 3599; do git fetch -q origin pull/$n/head && git merge-tree --write-tree --name-only HEAD FETCH_HEAD | grep -E '^CONFLICT' | sed "s/^/#$n: /"; done
   ```
   - #3600 (booking email links; 52 files; touches `lib/email/senders/booking.ts`, the appointment cancel route, `lib/payments/checkout/commit/index.ts`, `lib/booking/consultant-no-show.ts`)
   - #3590 (scheduling sweeps; `lib/cron/cleanup-registry.ts`, `lib/cron/schedule.ts`, `scripts/trials/expire-unpaid-trials.ts`, the generated job reference pages)
   - #3595 (cancel, reschedule and allocate inside the request; the cancel route, `lib/booking/allocation/allocate.ts`, `lib/stream/access-revocation.ts`)
   - #3599 (scheduling gauges; `lib/cron/pending-ages.ts`, `lib/observability/betterstack-telemetry.ts`)
   - #3601 and #3592 change `prisma/schema.prisma` (and may add migrations).
   If `dev` gains one of them before you push, merge `dev`, resolve keeping BOTH behaviours, and say in your report how. Generated job reference pages (`docs/jobs/01-cron-jobs-reference.md`, `docs/jobs/03-job-machinery-catalog.md`) are regenerated with the repo's generator, never hand-merged. If `dev` gains another PR's migration, rerun `scripts/ci/check-migrations.ts`; rename your own migration folder only if that check's ordering rule requires it (yours is applied nowhere), and say so.
4. **Counting review threads:** `gh api repos/practitionist/familiarise_web/pulls/N/ccr/review_threads` returns objects with `comment_ids`, `path`, `line`, `outdated`, `resolved`. Unresolved means `.resolved == false`.
5. **Budget.** Be economical: do not re-read files you already know, do not re-run a check that passed on the same head, and stop to report as soon as the brief is done.

Everything else in your spec, the common rules and any later instructions I sent you still applies.

6. **PR size.** CodeRabbit reviews at most 150 files in one PR. Keep every new PR under 150 changed files; if the work cannot fit, stop and report the split you propose.
