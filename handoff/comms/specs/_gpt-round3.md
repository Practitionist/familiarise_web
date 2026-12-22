# Outside review round 3 (18 December) — instructions common to every builder

The review text is at `/tmp/claude-0/s/560398072242/scratchpad/reviews/gpt-round3.md`. Read the `### #<your PR>` section, the row for your PR in "Checked and correct", and "Cross-PR conflicts and merge order". The reviewer may be wrong: the code is the source of truth.

## Order of work

1. `git fetch origin dev && git merge --no-edit origin/dev` (dev is `c26912aae`). Resolve conflicts; regenerate generated docs, never hand-merge them. Run `npx prisma generate` from the MAIN checkout only if the schema changed.
2. For EACH finding: verify against the code on your head. Verdict `real` / `partly` / `not real`, with `file:line` evidence. Write the verdicts to `reports/<your-workstream>-gpt3.md` in the scratchpad BEFORE you change code, and send nothing yet.
3. Fix every finding the orchestrator's message lists under FIX NOW that you verified as real or partly real. Test first: show the new test failing on your current head, then make it pass. Smallest change that closes the hole; no flags, no env knobs, no shims, no ticket numbers or history in comments (AGENTS.md section 1).
4. Findings listed under HOLD: verify, describe 2 or 3 ways to close it with size (S/M/L) and what each costs, recommend one, and DO NOT implement. The owner is being asked.
5. Checks on the final head, one lock hold each (`flock /tmp/fw-heavy.lock`, `FW_HEAVY_LOCK=/tmp/fw-heavy.lockdir`): your pre-push script copy (prisma generate, tsc, eslint, prettier, guards, whole jest) and `scripts/dev/db-tier-local.sh` for the database suites you touched. Docker is up. Never run anything against `DATABASE_URL`/`DIRECT_URL` (shared remote database).
6. Push. Add a row "Outside review 3" to the PR body's "Review rounds" table (finding, verdict, what changed). Resolve bot threads without replying. Do not comment on the PR.
7. Final message to the orchestrator: new head, per-finding verdict and fix, numbers (suites/tests for jest and the database tier), files changed count, anything left open, HOLD options.

## Facts read from the live databases on 18 December (both Supabase projects, read-only)

Production: 2 users, 0 `DpdpGrievance` rows, 0 users with `erasedAt`, 0 `EmailBatchOutbox` rows. Dev: 82 users, and the same three zeros. The platform is pre-launch. Do not write one-time conversions for data that does not exist; say so in the PR body with these numbers instead. A correctness fix on the code path is still wanted.

## Rules that stay in force

- Stream keys and the Stream MCP are the LIVE shared app: read-only tools and dry-run CLIs only. Resend and Novu keys are live: never send, never call them from tests or scripts.
- Never push to, rebase or comment on another person's PR branch. Only your own worktree and branch.
- Commits end with exactly `Co-Authored-By: Claude <noreply@anthropic.com>`; no session link, no model name. No `git stash`. `node_modules` is the symlink.
- Keep the PR under 150 changed files (the chat-channel PR is the one exception).
- `tx` only inside `$transaction`; CAS-in-WHERE for status changes; every send through `deliver()` or `stage()` + `attempt()`; one Sentry report per run; join-loading rule; row ids via `newId()`; a schema change is a new migration folder, an index on a live table is `CREATE INDEX CONCURRENTLY` in its own folder.
- A migration folder that is not applied anywhere may be renamed so it sorts after dev's newest folder; never rename or edit one that dev already has.

## Added 18 December 09:25 UTC (owner's instruction): docs, skills and agents move with the code

Every behaviour this round changes must be reflected, in the same PR, wherever the repo describes it: `docs/**` (keep the 80 to 85% current / 10 to 15% "Deprecated & Superseded Approaches" split of `docs/AGENTS.md`), the domain skill under `.claude/skills/<domain>/` (SKILL.md and its references), any `.claude/agents/*.md` that names the changed behaviour, and a nested `AGENTS.md` if a rule changed. Create, update or delete: a doc that describes removed behaviour is edited or removed, not left. In your final report list the doc, skill and agent files you touched and one line each on what changed; if none needed a change, say which you checked.
