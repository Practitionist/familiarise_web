# Taking over an outside-review round that another builder started

The previous builder of your PR was stopped by an app interrupt (not by a decision) on 18 December at about 09:15 UTC. Its work is committed in the worktree and NOT pushed. You finish the round. You have none of its memory, so read before you touch anything.

## Read, in this order

1. `/home/user/familiarise_web/AGENTS.md` and the nearest nested `AGENTS.md` for the files you will touch. They override everything else.
2. `/tmp/claude-0/s/560398072242/scratchpad/specs/_common-rules.md` and `/tmp/claude-0/s/560398072242/scratchpad/specs/_gpt-round3.md` (the rules of this round, including the last section: docs, skills and agents move with the code).
3. Your PR's section in `/tmp/claude-0/s/560398072242/scratchpad/reviews/gpt-round3.md`, and the inline review threads on the PR: `gh api repos/practitionist/familiarise_web/pulls/<N>/ccr/review_threads` (unresolved means `.resolved == false`).
4. The previous builder's verdict and progress file named in your brief (`reports/<ws>-gpt3.md`), and the PR's original spec named in your brief.
5. What is already done: `git log --oneline origin/<branch>..HEAD` and `git diff origin/<branch>...HEAD` in your worktree.

## Then

1. Make a checklist: every finding in your brief against the commits that exist. For each, confirm from the code and its test that it is really closed (do not trust the commit message); finish or fix what is missing. Test first for anything new, shown failing before the fix.
2. `git fetch origin dev && git merge --no-edit origin/dev` if dev moved. Regenerate generated docs; never hand-merge them. If the schema changed, run `npx prisma generate` from `/home/user/familiarise_web` when you finish (the worktree shares `node_modules`).
3. Docs, skills, agents: update, create or delete whatever describes behaviour this round changed (see the round rules).
4. Checks on the final head, one lock hold each: the pre-push script copy named in your brief, run as `flock /tmp/fw-heavy.lock <script>` with `FW_HEAVY_LOCK=/tmp/fw-heavy.lockdir` (prisma generate, cold tsc, eslint, prettier, guards, whole jest), then `scripts/dev/db-tier-local.sh` for the database suites the round touched. Docker is running. If the script is missing or does not fit, copy `scripts/dev/pre-push-checks.sh`. Other builders are queueing on the same lock: wait for it, never run a heavy job outside it.
5. Push to your branch. Update the PR body with `gh api -X PATCH repos/practitionist/familiarise_web/pulls/<N> -F body=@file`: add or complete the "Outside review 3" rows in "Review rounds" (finding, verdict, what changed), keep the last line `🤖 Generated with [Claude Code](https://claude.com/claude-code)` (the platform appends its own footer after it; leave that).
6. Resolve each inline thread you closed with a fix: `gh api -X POST repos/practitionist/familiarise_web/pulls/<N>/ccr/comments/<comment_id>/resolve`. Never reply on a thread, never comment on the PR, never approve or merge.
7. Append your outcome to the report file, then send your final report: new head, per-finding verdict and what closed it, jest and database-tier numbers (suites/tests), changed-file count of the PR, the doc/skill/agent files you touched, would-be conflicts with the other open PRs you know of, and anything not verified.

## Hard rules

Only `gh api` REST works (no `gh pr`, no GraphQL). Stream, Resend and Novu keys in the environment are LIVE: read-only, never send, never apply, never run a backfill. `DATABASE_URL`/`DIRECT_URL` are a shared remote database: never run migrations, seeds or writing scripts against them; database tests only through `scripts/dev/db-tier-local.sh`. Never `next dev` or `next build`. Never touch another person's branch or PR. Commit trailer exactly `Co-Authored-By: Claude <noreply@anthropic.com>`; no session link, no model name anywhere. No ticket numbers or history in code comments. No `git stash`.
