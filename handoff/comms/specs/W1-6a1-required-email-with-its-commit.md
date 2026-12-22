# W1-6a-1 — A required email is recorded in the same transaction as the change it reports (sweeps, class sessions, trial completion)

Worktree: `/home/user/worktrees/comms-sends-in-tx-1` · Branch: `claude/comms-sends-in-tx-1` (from `origin/dev` at `3ad501fa7` or later) · Deliver: one DRAFT PR into `dev`, under 150 changed files.

Read first, and treat as binding: `/tmp/claude-0/s/560398072242/scratchpad/specs/_common-rules.md`, all of `/tmp/claude-0/s/560398072242/scratchpad/specs/_restart-17dec.md` except the commit id in its item 2 (use what `origin/dev` is), root `AGENTS.md`, `lib/booking/AGENTS.md`, `lib/cron/AGENTS.md`, `lib/payments/AGENTS.md`, `docs/email/README.md`, `.claude/skills/notifications/SKILL.md`, `.claude/skills/workflow/references/review-defect-classes.md`.

## Why

Service mail (booking confirmation, cancellation, refund, trial and class notices) is now mandatory for the buyer or attendee: it is sent even when they turned that category off. At several places the state change commits first and the email's outbox row is written afterwards, in a `try` that logs and carries on. If that later write fails, or the worker stops between the two, the person never gets a mandatory notice and nothing retries it, because the sweep no longer selects the finished row. The in-app notice at these places is already staged inside the transaction; the email is not.

The repo's pattern for this already exists and is the one to use: render and screen the message BEFORE the transaction (`prepare…`), write the outbox row INSIDE it with `tx` (`stage…(tx, …)`), and attempt delivery AFTER commit (`flushNotificationsAfter` / `attempt`), with the relay delivering anything the attempt misses. Good examples on `dev`: `lib/payments/operations/booking-refund.ts` (`prepareRefundProcessedEmail` then `stageRefundNotice(tx, …, receipt)`), `lib/booking/allocation/notify.ts` (`firstPlacementConfirmation`), `lib/trials/cancel-notice.ts`. No new mechanism, table, job or flag.

## Sites in this PR (re-read each; they were listed from a review on `080c44f1a`, now merged)

1. `lib/booking/class-sessions.ts`, `stageVoidMakeUpNotice`, whose cancellation email is staged after the void commits by `lib/booking/session-outcome-sweep.ts`, `stageClassVoidEmails`.
2. `lib/booking/class-sessions.ts`, `cancelClassSession` (same post-commit staging; found by reading, confirm it).
3. `lib/booking/trial-completed-notice.ts`, `stageTrialCompletedNotices`, called after the trial is committed as COMPLETED from `scripts/appointments/auto-complete-appointments.ts` and from `app/api/trials/[trialId]/route.ts`.
4. `scripts/appointments/auto-complete-appointments.ts`, `completeConsultations` and `completeSubscriptions`.
5. `scripts/appointments/settle-cancelled-sessions.ts`, `refundAndTell`.

For each site, first write down (in the report and the PR body): which transaction commits the state change, what email is sent and to whom, whether it is required for that recipient under `lib/notifications/required-notices.ts`, where its outbox row is written today, and what happens today if that write throws. If a site is already in-transaction, say so and leave it.

## Numbered work

1. For each site where the row is written after commit: move the outbox write into the committing transaction using `tx`, with the message prepared before the transaction. Every helper called inside the transaction receives and queries `tx`; nothing reads the global `prisma` there (pool size is 1 on Netlify: a second connection inside a transaction deadlocks). Do not render React Email, call a vendor, or load recipients with the global client inside the transaction. Keep each transaction's isolation level, lock order and retry wrapper exactly as they are; if staging inside a Serializable retry loop means the prepare step must be outside the loop, put it there.
2. Where the refund itself is a separate committed step (`refundAndTell`), the email belongs with whichever transaction makes the fact it reports true (the cancellation or the refund row); say which and why. If the refund path already stages its own receipt in its transaction, do not add a second email: fix only the notice that is still post-commit.
3. After commit, attempt delivery the way the neighbouring code does (one flush per request or per swept row batch, never awaited inside the transaction). A failed attempt is not an error: the relay sends the staged row.
4. Idempotency: a sweep or request that runs twice must not stage the email twice. Use the entity reference and the existing dedupe the sender or the outbox already has (find it; cite it); if a site has none, key the stage on the state transition's own compare-and-set so the row is written only by the run that won it.
5. Sweeps report to Sentry once per run, never per row; keep that.
6. Remove the now-dead post-commit staging helpers and their `try`/`catch` fallbacks. No back-compat wrapper.
7. Tests, each shown failing on `origin/dev` first. For every site: (a) a database-tier test that the state change and the email's outbox row commit together, and that when the staging write is made to throw the state change rolls back (so the sweep or request retries it) rather than committing without the row; (b) a second run stages nothing more; (c) the recipient list and required flag are unchanged from `dev` (buyer or attendee required; host and co-presenters follow their own setting). At least one collaborator case (a class with an accepted co-presenter) and one organisation-funded case.
8. Docs: update `docs/email/README.md` and the notifications docs where they describe these notices, to the state after this PR. Add the site list that is NOT covered here (item "Out of scope") to the PR body.

## Collaborator and organisation scope (required section in the PR body, answered from code)

For each site: host expert, accepted co-presenter, removed collaborator, organisation owner or maintainer, organisation member, organisation-funded buyer, individual buyer: who gets the email, for whom it is required, and that this PR changes when the row is written and not who receives it.

## Out of scope (later PRs; list them in the PR body, do not touch them)

- The appointment cancel route and the reschedule routes and helpers (`app/api/appointments/[appointmentId]/cancel/route.ts`, `reschedule/**`, `lib/booking/reschedule-*.ts`): other people's open PRs #3595 and #3600 are changing them. This includes the cancellation email that can be lost when a committed cancellation is retried.
- `scripts/trials/expire-unpaid-trials.ts`: open PR #3590 already moves its notice into the transaction.
- Seat removal, support status changes, the pay link, and the other sites in issue #3586.
- Who receives which email, and any wording.

`scripts/appointments/auto-complete-appointments.ts` is also edited by #3600 (not merged). Keep your change in that file as small as you can, and report the would-be conflict.

If a site cannot be moved without changing a money rule, a status transition's guard, a lock order or an isolation level, STOP that site, finish the others, and report it under "Needs decision" with what you found, a recommendation, the size and a priority.

## Delivery

- Title: `fix(email): a required booking email is recorded in the same transaction as the change it reports (class void and cancel, trial completion, auto-complete, cancelled-session refund)`. Body: the per-site table from above (before and after), the scope section, checks with numbers, would-be conflicts with #3590, #3595, #3599, #3600, "Needs decision", "Not verified", a "Review rounds" table, `Part of #2767`, `Part of #3586`.
- Commit trailer exactly `Co-Authored-By: Claude <noreply@anthropic.com>`; no session link, no model name. Commit early and often: the container has restarted twice.
- Final head: pre-push copy in one lock hold; `scripts/dev/db-tier-local.sh` for the booking, trial, class-session and email-outbox suites. Push, open the DRAFT PR, leave it a draft.
- Report once to `/tmp/claude-0/s/560398072242/scratchpad/reports/W1-6a1.md`: PR number, head SHA, changed-file count, per-site result, check numbers, would-be conflicts, "Needs decision", "Not verified"; mark what you ran versus what you inferred.

Finish the whole brief. Stop only at a deliberate blocker or an owner decision. If you approach a session limit, commit what is consistent, push, open the draft PR marking unfinished items, and report.
