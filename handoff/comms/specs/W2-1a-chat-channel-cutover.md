# W2-1a — `ChatChannel`, dirty marks and the one reconciler (the cut-over PR)

Worktree: `/home/user/worktrees/comms-chat-channel` · Branch: `claude/comms-chat-channel` (from `origin/dev` at `e4dc5c351`) · Deliver: one DRAFT PR into `dev`. This is PR 1 of two; PR 2 (the contract migration and the leftovers) is NOT yours.

Read first, in this order: `/tmp/claude-0/s/560398072242/scratchpad/specs/_common-rules.md` (binding); the repo's `AGENTS.md`, `prisma/AGENTS.md`, `lib/cron/AGENTS.md`, `lib/booking/AGENTS.md`, `lib/payments/AGENTS.md`, `.claude/skills/stream/SKILL.md`, `.claude/skills/schema/` ; then the design, **`/tmp/claude-0/s/560398072242/scratchpad/designs/W2-1-chat-channel.md`**, in full. The design is the plan of record: its sections 2 (schema), 3 (reconciler), 4 (the 30-day, 7-day and 180-day rules), 5 (scope table) and 6.1 (PR 1's file list, tests and risks) are your work list. It was written read-only from `origin/dev`; where the code differs from what it says, follow the code, keep the design's intent, and record the difference in your report. Where the design left a point "not verified" (for example whether every capture rail writes a `BookingStatusHistory` row), verify it in code before relying on it and say what you found.

## The owner's decisions (these settle the design's open questions; do not re-open them)

1. A second, append-only marker table (`ChatChannelDirtyMark`) beside `ChatChannel`: yes.
2. **180 days**: a chat and its history are deleted 180 days after the last session of that chat, and never while any message in it is younger than 180 days. One number for everyone: it replaces the 90-day, 365-day and per-organisation numbers (`Organization.chatRetentionDays` stops being read in this PR; the column is dropped in PR 2). Our job enforces it; no Stream retention policy is set.
3. When every booking of a pair is cancelled or refunded, **both** people are removed from the direct message; history stays for the 180 days and both return to it on a new booking.
4. A person who leaves or is removed from an organisation loses that organisation's chats (rechecked by the reconciler, so they cannot reopen one). Personal chats are unaffected.
5. A direct message that comes from a webinar or class needs a **paid seat** (or a confirmed free or sponsored seat), the same rule as the event's group chat. An unpaid hold does not qualify.
6. An active paid subscription keeps its direct message open until the paid period ends plus 30 days, even with no session in the last 30 days.
7. Soft-deleted sessions do not count towards "last session": live sessions only, as the design defines them.
8. Event chats and team chats keep 7 days; a team chat reopens when a new session is scheduled on the plan.
9. "Leave" is removed from managed chats in the UI; "Hide" stays. Do NOT change any Stream grant: if a member can still remove themselves under today's grants, say so in the report (that is a control-plane change for a later owner-approved apply).
10. No dispute or support hold on deletion in this PR (it goes with the recording-holds work).
11. Already decided earlier: a direct message goes read-only 30 days after the pair's last session and reopens on a new booking; users cannot create channels themselves.

## Hard limits

- **Stream is the LIVE shared app.** You never call it: no drill, no backfill run, no reconcile run, no MCP write. Every Stream call in tests is mocked. The eight drills in the design's section 6.1 are NOT yours; list them in the PR body under "Needs the owner's approval before first run" exactly as the design states them, with the first-day limit of 10 channels a run that the owner will be asked to approve.
- The backfill script is written, tested against mocks and a local database, dry-run by default, and never run by you against anything remote.
- Money paths (`lib/payments/webhooks/handlers.ts`, `lib/payments/checkout/commit/index.ts`, `lib/payments/checkout/orchestrate.ts`): you add the mark inside the existing transaction with `tx` and remove the after-commit channel work the design names, and you change nothing else there: no amounts, statuses, ordering of money writes or isolation levels. Prove with the Serializable database test the design lists that two buyers of one webinar both commit.
- No feature flag, no dual-read period, no env knob. One job function registered once (`lib/cron/AGENTS.md`), on the one ticker, Postgres lease. Deleting the old reconciler, the old lifecycle job and the caches is part of this PR, as the design lists; after this PR no code reads or writes a column that PR 2 drops, and you prove that with a test in the style the design names.
- Other open PRs touch nearby files. #3565 changes `lib/stream/dm-channel-read.ts` (it adds a helper that reads a channel's top-level `organization_id`, used by `app/api/report/route.ts`) and will merge before you: when you delete that file, the helper and its test must survive in the place you choose, so `git fetch origin dev` and merge `origin/dev` before your final checks and resolve in that sense. #3588 changes `lib/compliance/erasure/`; erasure's chat leg is PR 2's, so do not touch that folder. The Video access work will change call ownership later; leave call rooms and their synchronous revocation exactly as they are.

## Order of work (commit in this order so the PR reviews in slices)

1. Migration (new folder, written against a local database, additive only: two tables, enums, CHECKs, indexes, the statement-level trigger with a pinned `search_path`, row-level security as the repo's other tables have it) and `prisma/schema.prisma`; schema docs per `prisma/AGENTS.md`.
2. `lib/stream/chat-channel/` (`rules.ts`, `marks.ts`, `desired-state.ts`, `reconcile.ts`) with their unit and database-tier tests, tests first. This is where the 30-day, 7-day and 180-day boundaries, the reason precedence, the intended-members rules per channel kind and the removal brake live, each with a test on its boundary.
3. The job registration and cadence, and the removal of the old job and reconciler.
4. One door per commit: payment and booking doors, collaborator doors, organisation doors, the open and create routes, the UI (Leave removed, the read-only notice says the reason).
5. The one-off backfill script (dry-run default, batches, marks only, no Stream call).
6. Docs (`docs/stream/` pages the design names, the decision record under `docs/decisions/`, the stream skill), current architecture first with a short closing section for what was replaced, per `docs/AGENTS.md`.

## Collaborator and organisation scope (required in the PR body, from the design's section 5, re-verified against your code)

The full table for host, co-host or co-instructor, moderator collaborator, removed collaborator, organisation owner or maintainer, organisation member, organisation-funded buyer and individual buyer: which chats each is in before and after. Tests: at least the removed co-host who is also an organisation manager (still in by the other rule), a removed organisation member who cannot reopen an organisation direct message, and an organisation direct message that goes read-only on deactivation and is not reopened by a personal booking.

## Delivery

- Title: `feat(stream): one ChatChannel table and one reconciler own chat membership, read-only state and deletion`. Body per the common rules, plus: the issues this closes or is part of exactly as the design's section 3.6 maps them, each written `Closes #N` or `Part of #N` with the issue's title (#2774, #2649, #2366, #2884, #3042, #3445, #2638; #2773 stays open and is named as moved to the Video access work); "Needs the owner's approval before first run" (the drills, the backfill, the first reconcile at 10 a run); the migration note (reaches the databases only through `db-migrate.yml`); what PR 2 will do; "Not verified".
- If the diff passes about 150 files, stop adding doors and say which remain, rather than opening a second PR on your own.
- Checks on the final head, under the lock: whole jest suite, `tsc`, eslint, prettier, the whole database tier (this PR adds a trigger on a table every booking test writes to). Regenerate the Prisma client from `/home/user/familiarise_web` under the lock when finished.
- Report once, at the end, to `/tmp/claude-0/s/560398072242/scratchpad/reports/W2-1a.md`: branch, head, PR number, every place the code differed from the design and what you did, checks with numbers, needs-decision items, not-verified items.

This is a long job on a machine shared with seven other agents; the heavy lock will make you wait. Finish the whole brief. Do not stop to list what remains or to offer to continue while doable work is left. Diagnose ordinary obstacles and work through them. Stop only at a deliberate blocker or a decision that is the owner's, and say plainly what you found. If you approach a session limit, commit what is consistent, push, open the draft PR marking unfinished items, and report the branch, the commit and the unfinished items.
