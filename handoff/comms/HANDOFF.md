# Communications productionisation: handoff

Written 21 December 2026, about 23:55 UTC, and updated 22 December at 00:55 UTC (section 0), by the orchestrating session that ran this effort from 14 to 22 December.
A new session starts on a new machine and sees only what is on GitHub. This folder is everything that lived only on the old machine.

Tracker issue: practitionist/familiarise_web#3583 (the checklist of record; `tracker.md` here is its body).

## 0. Update of 22 December, about 01:00 UTC: read this first

This section overrides sections 4, 5, 8 and 9 below wherever they differ. Sections 2, 3, 6, 7, 10 and 11 still hold.

### What the owner decided on 22 December

- **A new session takes over now**, on Opus 5.6 with Sonnet 5.6 workers, starting in plan mode, and does the overall productionisation from here. The old session stopped after merging the CI fix (#3721).
- **No internal second-look review agents.** The `independent-reviewer` step is dropped from the merge gate.
- **One outside (GPT) pass on the round-6 fix commits of the six PRs, then merge in order.** The owner runs it; the list to hand over is below.
- This folder's branch (`claude/modest-babbage-4yhwd1`) is a carrier and is never merged.

### Merge gate now, per head

1. Local whole suite and the affected database tier pass.
2. CI and SonarCloud green, 0 open threads.
3. The orchestrator has read the fix diff.
4. The owner's GPT pass on the fix commits has come back and its findings are fixed.

Order unchanged: #3604, #3627, #3626, #3629; #3644 at any time; #3613 after #3604. After each merge the next PR merges `dev`. Known conflict between #3604 and #3627 in `__tests__/db/booking/harness-edges.ts`: keep #3627's occurrence-write pause helper and #3604's removal of the obsolete chat mock. Merging #3604, #3613 or #3640 starts a `DB Migrate` run that waits for the owner.

### `dev`

Twenty-one merges from this effort: the nineteen in section 4, plus #3720 (model orchestration docs and agent definitions; `pr-triager` now Sonnet, the five Razorpay agents that edit money code now Opus) and #3721 (`mysql2` 3.27.0). #3721 fixed a break that turned every PR into `dev` red from 21 December 23:48 UTC: a new high advisory on `mysql2` failed the supply-chain step, and the type check and unit tests after it were skipped. A PR head pushed before #3721 merged shows that red; it needs `dev` merged in for a real result.

### The six round-6 PRs

No agent is running. Every worktree was clean and every commit is pushed. `dev` is at `3b883112b` (#3721). At 00:53 UTC the old session merged that `dev` into all six branches and pushed, so each head below is the fix work plus a merge of `dev` that changes only `package.json`, the lockfile and `.claude` docs. CI on these heads had just started when the session stopped: check it first. The check numbers are from the commit before that merge.

| PR | Head | Local checks on the fix | Orchestrator's read | Still owed |
|---|---|---|---|---|
| #3604 chat channels | `7ef0d1df5` | whole jest 2199/2200 on `ee9d78d4f` (the one red suite was a fixture from dev, fixed test-only in `a823337d2`; 118 affected suites pass after); database tier 225/225 suites | done, no finding; an internal second look also said "merge" and its three wording fixes are in `2be390607` | GPT pass |
| #3627 mentorship cycle | `9d4eb5c6d` | whole jest 2206/2206; booking and Stream database tier 200/200 | done, no finding | GPT pass |
| #3626 typed confirmations | `7e669179a` | whole jest 2208/2208; **database tier NOT completed** (the run was invalidated when another worktree regenerated the shared Prisma client; rerun `__tests__/db/booking __tests__/db/support`) | done, no finding | database tier, round-6 report (none written), GPT pass |
| #3629 support fixes | `337d876f7` | whole jest 2208/2208 and 26/26 database suites on `7c65a9451`; later commits are merges of dev only | done, no finding | GPT pass |
| #3613 quota hold and tiers | `7bff2cf41` | whole jest 2212/2212; 26/26 database suites; check-migrations and squawk clean; **local tsc ran out of memory at 6 GB and passed at 8 GB**, so watch CI's type check | structure read, no blocking finding | GPT pass (the sign-in slot reservation, `e417be643` + `88d48ee02` + `efafe479c`, has had no review by anyone but its builder) |
| #3644 plan reviews | `2685d338b` | the earlier fix commits passed; **`a826d4699` (test) and `96dc58192` (fix) are NOT verified**: the builder was stopped right after committing them. Run `__tests__/db/reviews` and the review unit suites, then the whole suite | `96dc58192`'s predicate read: it now covers consultation, mentorship, trial, webinar and class plans. Not checked: a booking whose plan row is missing, and the cache refresh when a 1:1 or mentorship plan's visibility changes | verification, round-6 report section, GPT pass |

Stacked drafts: #3649 `9a9e759b7` and #3650 `9cc05e0ba` now carry their parents' latest commits; #3632, #3639, #3638, #3640, #3641 are unchanged from section 4.

### What to hand the outside review (fix commits since the round-6 reviewed heads)

| PR | Reviewed head | Fix commits (tests first) | Questions worth asking |
|---|---|---|---|
| #3604 | `96fde0cc3` | `498742214`, `09b18e141`, `2db4aa086`, `a823337d2`, `2be390607`; dev-merge resolution in `ee9d78d4f` (`lib/cron/pending-ages.ts`, `lib/observability/betterstack-telemetry.ts`, `lib/observability/ops-digest.ts`) | lock order user row, membership rows, expert profile against every membership door; the two doors that take a user row after a membership row |
| #3627 | `593f84cd3` | `cabe42561`, `21e54bc15`, `41a05d5bc`, `53e18d3a8` | does every caller of `setSessionOutcome` hold the booking lock before the tranche lock; is the ruling's notice deduped against a sweep that already claimed the week; can a "lost" incident void be skipped for good; can `placeableNow` suppress a notice forever |
| #3626 | `f09913351` | `b5bde2c1a` | is any refund, payout or cancel door missing from the table in `docs/finance/70-operations/02-admin-money-doors.md` |
| #3629 | `8e44d2682` | `ab3afd029`, `80d7596eb`, `7c65a9451` | any public reply path that does not go through `observedCaseWhere` |
| #3613 | `c6b20b75f` | `8393b0c1c`, `b1a0def80`, `e417be643`, `88d48ee02`, `efafe479c` | (a) is the `Request` the Better Auth callback gets the same object the hook saw on sign-up and resend-code (tested only for password reset); (b) an unverified sign-in whose admission refuses for "no slot left" still has its code send scheduled; (c) the inline claim before a send checks attempts, anchor and not-settled, not recipient or payload: can a scrub change an unsettled outbox row without settling it; (d) credential sends without a slot do not count live slots; (e) between two usage recordings, can many sequential requests be admitted against the same stale usage |
| #3644 | `ecd0dfaff` | `e7370bd83`, `7c3392812`, `8a1c0580e`, `cabaf1ba2`, `a826d4699`, `96dc58192` | the shared public-review predicate for every plan type, null plan rows, cache refresh on a visibility change of a 1:1 or mentorship plan |

### Filed during the last hours

- #3723: an erased person's in-flight invitation accept, SSO sign-in or organisation create can leave them a live membership (P3, small; exists on `dev` today). Fix: read `User.erasedAt` under a key-share lock first in those three transactions.

### Still undecided or waiting on the owner (adds to section 9)

- Video access and consent build, then the chat edit and delete window: both now belong to the new session.
- Better Stack has no alerts for the two new chat gauges (`chatMarks`, `chatDirty`); the setup doc lists their thresholds.
- The reworded mentorship bell reaches Novu only when the owner runs the Novu sync.
- The check script's one allowlist entry (picomatch, expired 17 December) is dead and can be deleted in a one-line PR.
- Effort levels chosen for the Razorpay agents in #3720: high for the five that edit money code and for the code audit, medium for setup, diagnostics and the webhook tester. The owner has not objected or confirmed.
- The repo's pre-push script gives tsc 6 GB; #3613 needed 8 GB after merging dev.

### Housekeeping the old session did on leaving

Scheduled check-ins cancelled; its pull request subscriptions released so the new session can subscribe. The reminder owed at the very end (Stream call quality score for support, P3, size M) is now the new session's to give.

## 1. How to start a new session

Paste this as the first message:

> You are taking over the communications productionisation of this repo (Stream chat and video, support, feedback and reviews, notifications) from an earlier session. Start in plan mode. Run `git fetch origin claude/modest-babbage-4yhwd1`, then read, from that branch, `handoff/comms/HANDOFF.md` in full (section 0 first: it overrides the older sections), then the last 150 lines of `handoff/comms/carry-forward.md`, then `handoff/comms/specs/_common-rules.md`, `_docs-reminder.md` and `_gpt-round6.md`, and `handoff/comms/reviews/gpt-round6.md`. Read tracker issue #3583. Do not merge or open a pull request from that branch: it only carries the handoff. Check every pull request head in section 0 against GitHub before trusting it. Then give me a plan for: getting the six round-6 PRs through CI and my GPT pass and merged in order; the stacked PRs; the video access and chat edit-window builds; and the release to prod. Follow the rules in section 3, use Opus 5.6 only for money, state, access and concurrency code and Sonnet 5.6 for the rest, and bring every doubt or design choice to me through the ask tool with your recommendation, reasoning, size and priority.

If that branch does not exist on GitHub, this file was handed over on its own: paste the whole file as the first message instead. The folders named in section 11 were then not carried, and the tracker issue #3583 plus the pull requests themselves are the only other record.

Then, in order:

1. Check out the handoff folder somewhere outside the repo tree, for example `git worktree add /home/user/worktrees/handoff origin/claude/modest-babbage-4yhwd1`.
2. Read sections 3 to 6 of this file. Read `specs/_common-rules.md`, `specs/_docs-reminder.md` and `specs/_gpt-round6.md`: every builder gets all three.
3. Compare section 4's table with GitHub (`gh api repos/practitionist/familiarise_web/pulls/N`). Anything pushed or merged after this file was written wins.
4. Recreate a worktree per pull request you act on: `git worktree add /home/user/worktrees/<name> <branch>`, then `ln -s /home/user/familiarise_web/node_modules node_modules` inside it. Never `npm ci` in a worktree.
5. Start Docker if a database test is needed (section 10).

## 2. What is durable and what was lost

| Thing | Where it is now |
|---|---|
| All code | Pushed. Every branch of this effort is on GitHub at the heads in section 4. Nothing is unpushed. |
| Specs, outside reviews (verbatim), builder reports, issue drafts, design notes | This folder: `specs/`, `reviews/`, `reports/`, `issues/`, `designs/` |
| The running log of the effort | `carry-forward.md` (append-only, newest at the bottom; authoritative where it disagrees with a summary) |
| The checklist | Issue #3583; copy in `tracker.md` |
| The original restart plan | `plan.md` |
| Builder agents' working memory | Lost with the old session. Their results are in `reports/` and in the commits. A new builder starts from the spec, the report and the diff. |
| Check logs (jest, database tier) | Not carried (90 MB). Numbers that matter are in the reports and in `carry-forward.md`. |
| Stream drill scripts | Not carried on purpose: they write to the live Stream app. The approved drills are done. |

## 3. Rules that stay in force

### Security and vendors

- The Stream MCP and the Stream keys in the environment point at the LIVE shared Stream app (id 1366319, "Familiarise"). Agents use read-only Stream tools and dry-run CLIs. Every Stream write needs the owner's explicit approval for that action.
  Approved and done: round-1 and round-2 lock-down applies and drills; the 7 chat-channel drills.
  NOT approved: the chat-channel backfill, the first reconcile, removal of the self-removal grant, deletion of about 1,400 orphan test chats, any control-plane apply (message edit/delete time window, video call-type changes, "Apply A/B"), `--list-unmanaged` against the live app.
- Supabase: reads are free. Data writes only on familiarise-dev (`nppkaswdajqtzcsmldsu`). DDL anywhere, and any write on familiarise-prod (`vqyewssaezwlyiqcwnzm`), needs the owner's approval in the session. The `DATABASE_URL` in a cloud container is a shared remote database: never run a migration, seed or writing script against it. Database tests run only through `scripts/dev/db-tier-local.sh` (local Postgres in Docker).
- Never run `next dev`, `next build`, `prisma db push`, `prisma migrate dev/deploy` against either Supabase project, or the writing `npm run db:*` scripts. Migrations reach a database only through `db-migrate.yml` after the owner approves the run.
- Resend and Novu keys are real (Resend Free: 100 a day, 3,000 a month). Never send mail, never call Resend from a test or script, never try to trigger a real quota refusal, never run `novu:sync`. One production code path is approved: the relay reads Resend's usage endpoint once per run.
- Never push to, rebase, comment on or otherwise touch another person's pull request branch.
- The owner's email address is private. No secrets in output. No project or personal details in web searches.

### Git and GitHub

- Commit trailer is exactly `Co-Authored-By: Claude <noreply@anthropic.com>`. No session link, no model name, in commits or pull request bodies. Pull request bodies end with the "Generated with Claude Code" line; GitHub comments and issue bodies end with the "Generated by Claude Code" footer.
- In a cloud session only `gh api` (REST) works. Unresolved threads: `gh api repos/practitionist/familiarise_web/pulls/N/ccr/review_threads` (`.resolved == false`). Resolve: `POST …/ccr/comments/{id}/resolve`. Ready: `POST …/ccr/ready_for_review`. Merge: `gh api -X PUT repos/…/pulls/N/merge -f merge_method=squash -f commit_title="<title> (#N)" -f sha=<head>`. Retarget a stacked pull request: `gh api -X PATCH repos/…/pulls/N -f base=dev`.
- Never approve a pull request. Merge only on the owner's explicit ask (section 5 lists what the standing ask covers). Nothing touches `prod` without asking first.
- Resolve bot threads without replying. Comment on GitHub only to say why a suggestion is not done, to request a CodeRabbit review (`@coderabbitai review`, one review an hour), or once for a red check that a push cannot fix. Do not reply to the owner's QA comments on pull requests.
- One re-run per failed job at most. Never an empty commit. Never skip or disable a test to get green.
- CI on a pull request into `dev`: workflow "CI", job "Lint, TypeScript & guards" plus the summary "TypeScript, Tests & Build". "Unit tests" and "Build" show skipped on pull requests; that is normal, so the whole jest suite and the database tier run locally before a merge. A stacked pull request (base other than `dev`) gets no CI.
- CodeRabbit reviews at most 150 files, incremental reviews are off, a newly ready pull request is reviewed automatically when the hourly allowance is free. #3604 (212 files) skips CodeRabbit by the owner's decision.

### Code (root `AGENTS.md` applies in full; the ones that bit us)

- Inside `$transaction`, every helper takes and uses `tx`. Status changes use a conditional `updateMany` with the prior status in `WHERE`.
- Every send goes through `deliver()` or `stage()` + `attempt()`. One Sentry report per run, never per row.
- No feature flags, env knobs, back-compat shims, fallback dual reads. A schema change is a new migration folder in the same pull request. Row ids come from `newId()`.
- Comments state the current rule in one or two lines: no ticket numbers, no history.
- Every pull request updates `docs/**`, `.claude/skills/**`, `.claude/agents/*.md`, nested `AGENTS.md` and code comments for the behaviour it changes. The builder reports which it touched; the orchestrator checks at diff-read time.
- Collaborator and organisation (enterprise) scoping is checked in every subsystem audit and every diff read.

### How the owner wants to be asked

- Every doubt or design choice goes through the ask tool (at most 4 questions a call), recommended option first, with the reasoning, the size of the change and its priority (P0 to P3). Each question must stand on its own.
- Before every technical design or product direction question: web research, Indian market first, then foreign market, then better software systems; cite the sources.
- Small review buckets. Ask the owner for an outside (GPT) review when one is due; do not wait for too few big ones.
- Orthogonal or long tasks become GitHub issues with labels (`Enterprise`, `stream`, `support`, `notifications`, `meeting`, `chat`, `compliance`, `finance`, `booking`, `schema`, `enhancement`, `bug`, `tech-debt`, `reliability`, `monitoring`, `infrastructure`, `ux`, `documentation`, `launch: post-mvp`, `launch: pre-mvp`, `type: tracking`).
- Chat safety (#3546) is built last.
- Stream, Resend and DNS changes: propose each, apply only on the owner's go-ahead.
- Keep #3583 and the running log current after every merge and every decision.

## 4. State at handoff

`dev` head: `16d74386d`. 19 pull requests of this effort are merged into `dev`: #3556, #3557, #3558, #3560, #3554, #3563, #3561, #3559, #3562, #3565, #3607, #3564, #3588, #3603, #3610, #3602, #3625, #3609, #3647.

### The six pull requests of outside review round 6

Round 6 (19 December, `reviews/gpt-round6.md`) reviewed the "reviewed head" below. Verdicts: #3613 "do not merge"; the other five "merge after fixes". All fixes are committed and pushed, with `dev` `16d74386d` merged in.

IMPORTANT: the heads below were pushed at 23:47 UTC on 21 December BEFORE the builders' final local checks finished (pushed early so no work depended on the old machine). Until `carry-forward.md` or a later commit of this file records the whole-suite and database-tier numbers for a head, treat that head as unverified: run the checks before merging.

| PR | What | Reviewed head | Head now | Fix commits to read (tests first, then fix) |
|---|---|---|---|---|
| #3604 | One ChatChannel table and one reconciler (212 files, migration `20261218230000_chat_channel`) | `96fde0cc3` | `ee9d78d4f` | `498742214`, `09b18e141`, `2db4aa086` |
| #3627 | Mentorship cycle settle (hold dates and required email commit with the cycle) | `593f84cd3` | `53e18d3a8` | `cabe42561`, `21e54bc15`, `41a05d5bc`, `53e18d3a8` (added after the dev merge) |
| #3626 | One-admin screens, typed confirmations | `f09913351` | `3d87e2e1e` | `b5bde2c1a` |
| #3629 | Support operating fixes | `8e44d2682` | `7c65a9451` | `ab3afd029`, `80d7596eb`, `7c65a9451` (privacy copy) |
| #3613 | Quota hold and mail tiers (migration `20261219120000_email_sending_stop`) | `c6b20b75f` | `fb17bdc6e` | `8393b0c1c`, `b1a0def80` (findings 2 to 5); `e417be643`, `88d48ee02` (sign-in slot reservation: never reviewed by anyone); `efafe479c` |
| #3644 | Class and webinar pages show reviews and score | `ecd0dfaff` | `a1f2dfae8` | `e7370bd83`, `7c3392812`, `8a1c0580e`, `cabaf1ba2` |

Each branch also has one or two merge commits of `dev`. Where the dev merge needed a real resolution, read it: #3604 conflicted with dev in `lib/cron/pending-ages.ts`, `lib/observability/betterstack-telemetry.ts` and the generated job reference pages (those are regenerated, never hand-merged).

Round 6 findings and the decisions taken on them (full text in `reviews/gpt-round6.md`; decisions in the tracker's "Outside review round 6" section):

- **#3604.** P1: the erasure scrub recorded ACTIVE when a suspension committed mid-scrub. Fix: lock and re-read the memberships inside the scrub transaction, audit from the rows actually changed. P2: a failed token revocation skipped the DM freeze. Fix: freeze regardless.
- **#3627.** P1: the incident path chose `MENTORSHIP_EXTEND` from a stale read after a cancel. Fix: booking lock before tranche lock, re-read under it. P2: a pre-claim parked session ruled delivered got no notice. Fix: claim-aware settlement from the ruling. P2: the notice claimed completion for an unverified session. Fix: the notice claims nothing it has not verified.
- **#3626.** P1: the wallet refund-remaining door needs the typed word REFUND (orchestrator's call: always). P1: a support refund retry escaped the confirmation; now enforced where the execution is claimed. P2: `RefundDoorDialog` reset key omitted percentage, occurrence and top-up reference. The review also asked for a full table of money doors and their confirmation: check the builder's report or rebuild it from the diff.
- **#3629.** P2: a co-presenter reply could commit after a concurrent close. Fix: status and `deletedAt: null` in the write predicate on every public reply path. Plus the owner's QA copy fix: Privacy Policy sections 4.2 and 6 list Contact Us among the Turnstile-checked forms.
- **#3613.** P1: an admitted credential mail could be lost. Owner's decision: reserve a sign-in slot atomically at admission (eight requirements, in `carry-forward.md` and the tracker). P1: an expired trial lease passed, and ordinary sends skipped the final gate check. Fix: lease on the database clock, revalidate before every provider call. P1: erasure after the batch is anchored. Guarantee chosen: an erasure before the final check stops the send; during the provider call it cannot be recalled; no lock is held across HTTP. P2: the usage read slept through a limit stop, and a limit older than 24 hours stayed in force. P3: the digest reported twice.
- **#3644.** P1: the plan gate was bypassed on expert-level public readers. Owner's decision: reviews of archived plans stay listed; reviews of ORG_ONLY plans are hidden from every public list and breakdown (home, explore, JSON-LD, counts) but still count in the expert's score; one shared predicate. P1: a cached response outlived a private flip. Fix: plan review responses are always `private, no-store`. P2: the histogram revealed a withheld anonymous rating. Fix: below the gate the histogram counts only listed reviews.

The owner's QA on previews (21 December): #3644 empty state reads correctly on a class and a webinar (populated list, threshold and pagination not checked). #3629 retention table and contact form are fine; not verified: verifier-unavailable response, staff resolution notes, follow-up queue, deletion job.

### Stacked pull requests (all drafts, no CI until retargeted to `dev`)

| PR | Stacked on | Head now | Note |
|---|---|---|---|
| #3632 class-wide cancel needs a fresh sign-in | #3626 | `8c0067130` | Needs #3626's new head merged in |
| #3639 mentorship started email commits with its first session | #3627 | `368ccc41f` | Conflicts with its parent's new head |
| #3638 admin second-factor recovery by email | #3613 | `5d50d1cb8` | Conflicts with parent |
| #3640 relay sends the stored request (migration `20261219130000_email_outbox_stored_request`) | #3613 | `d6b353f88` | Conflicts with parent. On resume: a mismatch shows UNCONFIRMED |
| #3641 invitation email is a credential, large import | #3613 | `c12385a8c` | Conflicts with parent. On resume: refuse at "Send again" when the capability is lost, keep auto-continue, drop its copy of the bell fix, use #3613's reservation helper for invitations |
| #3649 co-presenters cannot read learners' case threads | #3629 | `30c621c1c` | Parent's fixes already merged in and pushed |
| #3650 received time for recorded complaints, refund-on-its-way line | #3649 | `aa862f358` | Parent merged in and pushed. The orchestrator has not read this diff yet |

Also open: #3555 grievance officer (draft, conflicts with `dev`, blocked on the officer's name, landline and mobile); #3720 model orchestration docs (section 8).

## 5. Merge gate and order

The owner's standing ask of 19 December covers #3604, #3627, #3626, #3629 and #3644 only, and only when every condition holds for the head being merged:

1. Fixes pushed; whole jest suite and the affected database tier pass locally on that head.
2. CI and SonarCloud green; 0 unresolved threads.
3. The orchestrator has read the fix diff, including docs, skills and comments.
4. A fresh-context `independent-reviewer` agent has checked the fix commits only (once per head).

Order: **#3604, then #3627, then #3626, then #3629. #3644 at any time.** After each merge the next one merges `dev` again before its own merge. Known text conflict between #3604 and #3627 in `__tests__/db/booking/harness-edges.ts`: keep #3627's occurrence-write pause helper and #3604's removal of the obsolete chat mock.

Not covered by the standing ask (ask first): #3613, #3720, every stacked pull request below, anything on `prod`.

- **#3613**: after its fixes are green, give the owner the new head for one narrow outside pass. #3604 merges before #3613 (migration order).
- **Stacked, lower risk** (#3632, #3639, #3649, #3650): after the parent merges: merge `dev`, retarget to `dev`, checks once, mark ready, CodeRabbit, orchestrator's read plus second-look agent, then merge.
- **Stacked, higher risk** (#3638, #3640, #3641): same preparation, then one small outside-review bucket from the owner before any merge.
- Merging #3604, #3613 or #3640 starts a `DB Migrate` run that applies nothing until the owner approves it, on dev first and later on prod.
- **Release**: one outside review of the whole dev-to-prod diff; one Sonnet background agent opens the dev-to-prod pull request with release notes, the migrations awaiting approval, env and vendor steps (Novu sync, Resend plan limit, Stream applies) and the go-live checklist, and watches CI. The owner merges it.

## 6. Overlap with other people's open pull requests (checked 23:48 UTC, 21 December)

"Whoever is green first" merges first; the second merges `dev` and re-reads the shared code. Never touch their branches.

| Their PR | Shares files with | Files that need a real read |
|---|---|---|
| #3600 booking emails open the booking | #3604, #3627, #3613, #3626, #3629 | `lib/payments/checkout/orchestrate.ts`, `lib/payments/checkout/commit/index.ts`, `lib/booking/consultant-no-show.ts`, `lib/email/senders/booking.ts`, `lib/novu/templates/b2c.ts` |
| #3716 class checkout bound to sessions shown | #3604, #3627 | `lib/payments/checkout/orchestrate.ts`, two class database tests, `harness-class-series.ts` |
| #3611 held plan refused before a gateway order | #3604 (and schema) | `lib/payments/checkout/orchestrate.ts`, `lib/payments/webhooks/handlers.ts` |
| #3543 replayed checkout keeps the deadline | #3604 | `lib/payments/checkout/orchestrate.ts` |
| #3713 organisation plan host rule | #3604, #3627 | the consultation and subscription booking routes |
| #3592 parked invoice capture refund | #3626, #3604, #3627 (and schema) | `lib/backoffice/needs-attention.ts`, `parked-capture-refund-action.db.test.ts` |
| #3660 refund left to a person closes from its own row | #3626, #3613 | `lib/backoffice/large-action-digest.ts`, admin money doors doc |
| #3689 group session refund escalation | #3629 | support intake doc only |
| #3612 one session count on every screen | #3644 | the class plan page and `ClassDetails.tsx` |
| #3542 expert profile one column | #3644 | `ExpertProfileClient.tsx` |
| #3601, #3611, #3592 | every branch with a migration | `prisma/schema.prisma`; re-check migration folder order when either lands |

Among the six themselves: #3604 shares 2 to 5 files with each of #3627, #3626, #3629 and #3613; #3613 shares 1 or 2 with #3627, #3626 and #3629; #3644 shares none. This is why #3604 goes first.

## 7. What to build next (decided 21 December)

1. **Video access and consent** (`specs/W2-2-video-access.md`): Opus builder, start when at most three Opus builders are active. Stream applies only on the owner's go-ahead.
2. **Chat edit and delete window** (`specs/W2-9-chat-edit-delete-window.md`): Sonnet builder, start when #3604 is merged.
3. Recordings (`specs/W2-3-recording-access-and-holds.md`): access and expiry first, then holds. Waiting.

Remaining workstreams after those: environment tag on outgoing mail (`specs/W1-5c-environment-tag.md`, after #3640); the reviews contract migration; chat-channel backfill and first reconcile (after #3604 is live; needs Stream approvals); the production Stream app; the rest of "sends inside the transaction"; chat safety #3546 last. Follow-ups already noted: drop `EmailBatchOutbox` (#3605); remove the detail route's unused approve path; the contract migration that drops `DpdpGrievance` must refuse while a row exists; the Vercel move checklist; Stream SDK upgrade #3636.

Worker split (owner, 21 December): Opus only for money, state, access and concurrency code and for the second-look reviewer; Sonnet for UI, docs, merges of `dev`, final check runs and small pull requests (#3632, #3639, #3650, the chat window). At most four Opus builders at once. The orchestrator reads every Sonnet diff.

## 8. Models and the docs pull request

- Opus 5.6 (`claude-opus-5-6`) and Sonnet 5.6 (`claude-sonnet-5-6`) were released on 21 December. Measured in the old session (started before the release): `model: sonnet` agents ran as `claude-sonnet-5-5` and `model: opus` agents as `claude-opus-5-5`, and agent definitions added mid-session were not picked up. A session started after the release should resolve the aliases to 5.6; verify once by reading the `"model"` field in a subagent's transcript file.
- #3720 (`claude/docs-model-orchestration-5-6`, head `110040eed`, 3 files, SonarCloud and CodeRabbit green): updates `.claude/skills/workflow/references/model-orchestration.md` (new section 5.1 with the worker split), `.claude/agents/README.md` and the workflow skill. Not merged: the owner has not asked.
- Open items the docs agent raised, undecided: move `pr-triager` to Sonnet; a dedicated Sonnet builder definition; the nine `razorpay-*` agents run on Sonnet yet some edit money code; the "two builders on 8 GB" rule is stale against the four-Opus cap (the machine has 4 cores and 16 GB); an effort re-sweep for 5.6; a decision record for the split; the inferred rule that a merge conflict in money or state code goes back to the owning Opus builder.
- The weekly Opus limit stopped the builders twice (19 December, twice); the owner reset it both times. Six Opus builders plus reviewers can hit it again: Sonnet `check-runner` for check runs, and reviewers only on final heads.

## 9. Waiting on the owner

Decisions to bring through the ask tool:
- #3720: decided 21 December, 23:56 UTC: fix the agent definitions to match the worker split (`pr-triager` to Sonnet; the razorpay agents that edit money code to Opus), then the orchestrator merges it. Check whether it is merged.
- Handoff timing: decided the same hour: the old session finishes the merge train of #3604, #3627, #3626, #3629 and #3644 first. If any of those is still open when you read this, section 5 applies to it.
- #3613's narrow outside pass, once its head is green.
- The outside-review bucket for #3638, #3640, #3641, once they are rebuilt on `dev`.
- Each Stream apply listed as not approved in section 3, when its code is live.

Actions only the owner can take:
- Grievance officer details for #3555.
- Novu sync (never run by an agent).
- Resend: team MFA; upgrade to Pro (#3616) and enter the plan limit on System health.
- Create the production Stream app.
- Browser checks on previews: meetings, chat, a populated review page, and the unverified items on #3629.
- Counsel confirmations noted in the tracker.
- Approve each `DB Migrate` run (dev, then prod).

**Reminder owed at the very end of the effort:** the owner chose "remind me at the end" for the Stream "call quality score for support" feature (P3, size M). Undecided.

## 10. Machine recipes

- Heavy commands (whole jest, tsc, database tier) run one at a time: `flock /tmp/fw-heavy.lock <command>`. Whole jest about 8 minutes; a wide database tier (booking + stream, about 200 files) about 15 minutes; a narrow one under a minute. With several builders the queue is the bottleneck, so give check runs to one `check-runner` agent per head, not to each builder twice.
- Pre-push checks: `scripts/dev/pre-push-checks.sh`. Database tier: `scripts/dev/db-tier-local.sh <log> <test paths>`.
- Docker after a container restart: `rm -f /var/run/docker.pid /var/run/docker/containerd/containerd.pid /var/run/docker/containerd/*.sock*; (nohup dockerd > <log> 2>&1 &)`.
- A cloud container can restart: files and worktrees survive a restart, running agents do not. It does not survive the end of the session. Push early.
- Read `date -u` before writing a time into the log or the tracker.

## 11. File map of this folder

- `HANDOFF.md`: this file.
- `carry-forward.md`: the running log, 16 to 21 December.
- `tracker.md`: body of #3583 as last written (23:57 UTC, 21 December).
- `plan.md`: the restart plan of 16 December.
- `specs/`: one spec per pull request (`W<wave>-<n>-<name>.md`) plus the three rule files (`_common-rules.md`, `_docs-reminder.md`, `_gpt-round6.md`).
- `reviews/`: outside reviews rounds 2 to 6 verbatim, and one saved CodeRabbit round.
- `reports/`: builder reports per pull request and per review round (`-gpt3` to `-gpt6`). Round-6 reports exist as drafts for #3613 (`W1-5a-gpt6.md`), #3627 (`W1-6a2-gpt6.md`) and #3626 (`W1-8c-gpt6.md`); #3604, #3629 and #3644 have no round-6 report yet.
- `issues/`: drafts of the issues and comments filed during the effort, and the three umbrella issue bodies (#2765 Stream, #2766 support and reviews, #2767 notifications).
- `designs/`: the three design notes (relay fidelity, chat channel, review score model).
