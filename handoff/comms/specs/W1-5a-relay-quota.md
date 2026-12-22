# W1-5a — The email relay waits out a quota refusal instead of burning the message, and a fan-out reports once

Worktree: `/home/user/worktrees/comms-relay-quota` · Branch: `claude/comms-relay-quota` (from `origin/dev` at `3ad501fa7` or later) · Deliver: one DRAFT PR into `dev`, under 150 changed files (expect 14 to 20).

Read first, and treat as binding: `/tmp/claude-0/s/560398072242/scratchpad/specs/_common-rules.md`, all of `/tmp/claude-0/s/560398072242/scratchpad/specs/_restart-17dec.md` (the commit id in its item 2 is out of date: use what `origin/dev` is), root `AGENTS.md`, `lib/cron/AGENTS.md`, `docs/email/README.md`, `.claude/skills/notifications/SKILL.md`, `.claude/skills/workflow/references/review-defect-classes.md`.

The design is `/tmp/claude-0/s/560398072242/scratchpad/designs/W1-5-relay-fidelity.md` (read-only work from `3ad501fa7`; every `path:line` in it must be re-read before you rely on it). This spec is PR 1 of its section 7: gaps G1, G2 and G6, rules Q0 to Q7 and S1 to S4 of its section 3. Where this spec and the design differ, this spec wins. PRs 2 to 4 of the design (exact stored request, environment tag, organisation invitation as a credential) are NOT in this PR.

## Why

Resend refuses a send with HTTP 429 when the day's or the month's quota is used up (`daily_quota_exceeded`, `monthly_quota_exceeded`). Today the relay treats that like any other failure: the row uses up an attempt on every retry, is dead-lettered after about 10.5 hours (before the daily quota resets at 00:00 UTC), and after 23 hours cannot be replayed even though Resend never accepted it. Every other due row in the same run also spends a request against a quota that is already gone. Mandatory mail (receipts, cancellations, refunds) is lost that way. Separately, the inline send path reports to Sentry once per failed row inside fan-out loops, which the repo's rules forbid.

## Owner decisions this PR carries out

- A message refused for quota is HELD, not dropped: it waits for the reset and is sent then. (The owner may also turn on pay-as-you-go at Resend; that is a billing setting, not code.)
- One Sentry report per run or per fan-out, never per row.
- No feature flag, no environment knob: the wait after a monthly refusal is a code constant.

## Numbered work (rule ids are the design's)

1. **One classifier (Q0).** In `lib/email/classify.ts`, one function turns a Resend error (its structured `name` and status code, not its text) into one of: `quota_daily`, `quota_monthly`, `rate_limited`, `in_flight`, `idempotency_mismatch`, `terminal:<slug>`, `transient`. Both the inline path (`attempt()` in `lib/email/deliver.ts`, replacing its ad-hoc checks) and the relay use it. Check the error names against Resend's current error reference (https://resend.com/docs/api-reference/errors and https://resend.com/docs/api-reference/rate-limit) and against what the installed `resend` SDK actually returns (read `node_modules/resend`); a table-driven test maps every documented name to its class. In THIS PR `idempotency_mismatch` keeps today's terminal handling (the exact-request PR changes it); classify it, do not change what happens to it.
2. **Daily quota in the relay (Q1, Q2).** A relay send refused with `quota_daily` leaves `attempts` unchanged, sets the row to `RETRY` with `nextRetryAt` at the next 00:00:00 UTC and a `lastError` that names the quota, and starts no further provider call in that run. In the same run, one `updateMany` defers every other unsettled, due, non-credential row to the same instant, so the job's idle probe finds no work until the reset. Credential rows are left for the relay's existing credential handling. Keep the compare-and-set on status in every write.
3. **Monthly quota (Q3).** Same as item 2 with `nextRetryAt = now + 1 hour` (one named constant).
4. **The 23-hour replay anchor (Q4).** `stampFirstAttempt` (in `lib/retry/provider-window.ts`) reports whether THIS call set the anchor. When it did, and the provider's answer was a definite refusal (an HTTP 4xx with an error body, the three 429s included), the settle clears `firstAttemptAt` again. An ambiguous outcome (timeout, network error, 5xx, `in_flight`) keeps it. `stampFirstAttempt` has other callers (bells, batch): their behaviour must not change; show that in the report.
5. **Rate limit in the relay (Q5).** `rate_limited` uses no attempt, clears the anchor under item 4, leaves the row due, and ends the run's sending. The inline credential path keeps its single retry after `retry-after` (capped as today).
6. **A fan-out stops at quota (Q6).** In `attemptStaged` (`lib/email/send-to-recipients.ts`), once an attempt returns `quota_*`, the remaining rows are not attempted; they stay `PENDING` for the relay.
7. **Reporting (Q7, S1 to S4).** `attempt()` no longer calls Sentry; it returns the failure's kind. `deliver()` (one message) reports at most once, and only for a terminal failure, a missing configuration, or quota. `attemptStaged`, `sendToRecipients` and the organisation bulk-import loop each report at most once per call, with counts by kind, and report nothing when every failure is transient (the row is durable and the relay reports exhaustion). The relay keeps one event per alert key per run and gains one key for quota (fingerprint by daily or monthly) plus one ops-chat line per run. Grep for every caller of `attempt()` and `reportSendFailure` and list them in the PR body with "reports once per call" or "does not report".
8. **Admin replay.** Check `lib/email/replay-policy.ts` against items 2 to 5: a row held for quota is not offered as a failure to act on (it is waiting, not dead), and a row that was only ever refused for quota stays replayable past 23 hours if it does end up dead. If the admin "email backlog" screen lists `RETRY` rows, show the quota hold in plain words ("waiting for the sending quota to reset"), derived from the stored error; no new column.
9. **Docs.** `docs/email/README.md` and the jobs reference, to the state after this PR; regenerate generated job pages with the repo's generator, never by hand. Put the superseded behaviour in the closing "Deprecated & Superseded Approaches" section, per `docs/AGENTS.md`.
10. **Tests**, each shown failing on `origin/dev` first: the classifier table; 20 due rows with the first refused for daily quota gives exactly one provider call, no `attempts` change, and every due non-credential row deferred to midnight UTC while a credential row is untouched; the idle probe is false until the reset and true after; monthly defers by one hour; a row refused only for quota is replayable after 23 hours and a row that once timed out is not; `rate_limited` uses no attempt and stops the run; a 10-row fan-out stops after a quota refusal with one provider call; 50 rows failing terminally in a fan-out give exactly one Sentry capture and 50 transient failures give none; the relay emits one quota event per run. Database-tier tests for the relay's writes (the deferral `updateMany` and the compare-and-set) where the existing relay suites live.

## Collaborator and organisation scope (required section in the PR body, answered from code)

State for each of organisation owner or maintainer, organisation member, organisation-funded buyer, individual buyer, host expert, accepted co-presenter and platform admin: whose mail is held when quota runs out (everyone's alike: say so, and show there is no per-organisation or per-role ordering in the relay), who can see a held or dead row (platform admin only: cite the permission) and that this PR gives nobody new access. Include one test where an organisation-funded booking's mandatory email is among the held rows and is sent after the reset, and one for a co-presenter notice.

## Overlap with open PRs

- #3603 (newsletter campaigns, mine, not merged) also edits `jobs/email/retry-failed-emails.ts`, `lib/email/deliver.ts` and `__tests__/email/retry-failed-emails.test.ts`. Build on `dev`; test-merge against `origin/claude/comms-campaigns` and report the conflicts and how the second to merge should resolve them (the campaign step must also stop at quota). Do not merge that branch into yours.
- #3610 (mine, not merged) touches `lib/email/senders/booking.ts` and `docs/email/README.md`; report the would-be conflict.
- #3590, #3595, #3599, #3600 (other people's): never push to, rebase or comment on them; test-merge and report only.

## Out of scope

Storing headers and tags on the row and replaying the stored request; the environment tag and the webhook filter; organisation invitations as credentials; relay cadence and ordering (#3548); anything in the campaign tables. If an item needs a schema change, a money rule, an access rule or a product choice this spec does not name, STOP that item and report it under "Needs decision" with a recommendation, the size and a priority.

## Delivery

- Title: `fix(email): a quota refusal holds mail until the quota resets instead of using up its retries, and a fan-out reports to Sentry once`. Body: what changes as numbered rules a reviewer can check against the tests, the caller list from item 7, the scope section, checks with numbers, would-be conflicts, "Needs decision", "Not verified", a "Review rounds" table, `Part of #2767`.
- Commit trailer exactly `Co-Authored-By: Claude <noreply@anthropic.com>`; no session link, no model name. Commit early and often (the container has restarted four times today).
- Final head: pre-push copy in one lock hold; `scripts/dev/db-tier-local.sh` for the email, outbox and notification suites. If Docker is not running, start it with `rm -f /var/run/docker.pid; nohup dockerd >/tmp/claude-0/s/560398072242/scratchpad/logs/dockerd-builder.log 2>&1 &` and wait a few seconds. Push, open the DRAFT PR, leave it a draft.
- Never send a real email and never exhaust the real Resend quota to test anything: the Resend key in this container is live. Every provider answer in tests is a stub.
- Report once to `/tmp/claude-0/s/560398072242/scratchpad/reports/W1-5a.md`: PR number, head SHA, changed-file count, per-item result, check numbers, would-be conflicts, "Needs decision", "Not verified"; mark what you ran versus what you inferred.

Finish the whole brief. Stop only at a deliberate blocker or an owner decision. If you approach a session limit, commit what is consistent, push, open the draft PR marking unfinished items, and report.
