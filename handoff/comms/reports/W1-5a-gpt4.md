# W1-5a, outside review 4 on PR #3613

**New head:** `e47f858cd`, pushed to `claude/comms-relay-quota`. `origin/dev` at `c2d8ca36f` (#3609) is merged. The PR is still open, and its draft state is unchanged.
**Files against dev:** 52 (it was 32). There is one new migration folder, `prisma/migrations/20261219120000_email_sending_stop`. It sorts after #3609's `20261218100100` and before #3604's `20261218230000_chat_channel`.

## Verdicts and what closed each finding

1. **P1. A quota hold does not stop every sender: legit.**
   - The gaps on the old head:
     - `attempt()` sent during a hold.
     - The relay deferred only the rows that were due at the moment of refusal.
     - `sendToRecipients` made one refused call per recipient.
     - Legacy batches had no hold.
   - What closed it:
     - A new table, `EmailSendingStop`, holds one row per provider account.
     - Every Resend call passes `passSendingGate` first (`lib/email/sending-stop.ts`).
     - A refusal writes the stop, the refused row's outcome and the hold on queued mail in one transaction (`stopSending`).
     - Past the deadline, one trial send is claimed with a conditional `updateMany` on `until`, using a 2-minute lease. A success deletes the row.
     - Credential requests get the honest refusal described under D2.
2. **P1. Legacy batches and held campaign mail: legit.**
   - The batch quota branch now runs before `attempts` is incremented. Test: a batch at 4 attempts stays `RETRY` at 4.
   - The anchor is stamped after the gate, and only a definite refusal clears it. So an ambiguous send held past 23 h closes as `review:provider_acceptance_unknown`, without a resend.
   - `settleStaged` maps that outcome to a new enum value, `CampaignRecipientStatus.UNCONFIRMED`, in the same migration. The Newsletter page shows "N unconfirmed".
3. **P2. `mailHeldForQuota` and `noteFailure` gaps: legit.**
   - `mailHeldForQuota`, `deferDueMail`, the `quota:` marker, `quotaRetryAt` and `lib/email/quota-hold.ts` are deleted. There is no dual read.
   - The hold check is now the stop's deadline.
   - Relay settles match the `attempts` they read. Inline settles match `attempts = 0`.
   - The campaign step checks its lease again right before the provider call.
4. **P2. Unknown 409 and 429 were retryable: partly legit.**
   - Per D3, an unknown 429 stays a rate limit: it pauses all sending through the stop and counts one attempt.
   - An unknown 409, and every other unknown 4xx, is now `terminal:<name>` (or `terminal:http_<status>`).
   - I checked the names against Resend's error page (fetched on 18 December). Its 409 names (`forge_not_enabled`, `resource_in_use`, `resource_locked`) are now terminal. `daily_search_quota_exceeded` and `run_quota_exceeded` are unknown 429s.
5. **P2. Several Sentry events per run: legit.**
   - `createRunReport` (`lib/email/send-report.ts`) sends one event per run, flushed in `finally`.
   - The relay and the campaign step share the job's report.
   - The erasure completion sweep passes one report to every notice (`completeErasureRequestIfSettled(..., notes, report)`).
   - A fan-out's render failures now give one event per call.
   - Left as follow-up:
     - the moderation sweep's `captureRetryError` (one event per failed summary write, `scripts/cleanup/retry-moderation-enforcement.ts`);
     - `stage()` reporting each failed staging write (`lib/email/deliver.ts`).
6. **P3. The hold was expensive to check: legit.**
   - During a stop, the probe and the relay each make one read: the stop row.
   - The `campaignSendRefusal` read is joined (`relationLoadStrategy: "join"`).
   - System health shows a banner: "Email sending stopped until <time> (<reason>), N emails waiting." It is rendered by `SystemHealthBanners`, fed by `readSendingStopView` in the page's server read, at request time with no build-time read.

## The owner's decisions as built

- **D1.** Deadlines:
  - daily: the next 00:00 UTC;
  - monthly: one hour later, which gives one coordinated trial an hour;
  - rate limit: `Retry-After`, or 5 minutes without it.

  A named rate limit pages no one. Held mail goes first: rows are read oldest first, and the campaign claims nobody while the relay left due mail (`heldMailLeft`).
- **D2.** A Better Auth plugin, `sendingStopPolicy`, refuses before anything is created or sent:
  - paths: `/sign-up/email`, `/request-password-reset`, `/email-otp/send-verification-otp`, and an unverified `/sign-in/email`;
  - answer: 503, code `EMAIL_SENDING_STOPPED`, `sendingStop: {reason, until}`, the same for every address.

  `humanizeAuthError` builds the person's words. A credential message that still reaches `attempt()` is dead-lettered without a send as `stopped:<reason>: not sent …`. That is an expected prefix: it neither pages nor appears in the backlog list.
- **D3.** As in finding 4.
- **D4.** As in finding 2. The existing outcome `review:provider_acceptance_unknown` is reused. The smallest honest mapping for a campaign recipient was a new `UNCONFIRMED` enum value.

## The exact user-facing strings

- **Daily stop:** "We can't send email right now. Please try again after <time>." `<time>` is `Intl.DateTimeFormat(undefined, {dateStyle: "medium", timeStyle: "short"})` of the deadline, in the reader's locale and zone. The error card's title is "We can't send email right now".
- **Monthly stop, or a rate-limit pause over a minute:** "We can't send email right now. Please try again later."
- **A rate-limit pause of a minute or less:** the request goes through.
- **System health banner:** "Email sending stopped until <time> (daily sending quota reached | monthly sending quota reached | rate limited), N emails waiting."

## Every Resend caller and how the stop covers it

- **`sendOnce` → `client.emails.send` (`lib/email/deliver.ts`).**
  - Gated by `openGate` in `attempt()`, and again before the credential retry.
  - Reached through: `deliver()` and every direct sender; `sendToRecipients`; `attemptEach` / `attemptStaged` / `attemptStagedEmail(s)` (bookings, refunds, payouts, billing, contracts, dunning, reminders, data exports, `flushNotificationsAfter`, invitations, bulk import, incident report, erasure notices); the campaign step; the large-action digest; the newsletter test send.
- **`sendStoredRow` → `emails.send` (relay single rows).** One stop read per run, plus `passSendingGate` before each send and before the anchor stamp.
- **`sendBatchRow` → `batch.send` (relay legacy batches).** `passSendingGate` before each batch and before the anchor stamp.
- **`new Resend()` in `app/api/webhooks/resend/route.ts`.** Used only for the signature check; it makes no API call.

## Statement counts

- **Idle probe:** during a stop, 1 read (pinned in the database tier). Outside a stop, the stop read plus at most 3 reads.
- **Relay during a stop:** 1 read and no call (pinned in the unit test). The campaign step after it, flagged `heldMailLeft`, reads no stop. It reads the due campaigns, then for each campaign the outcome copy and the open-recipient count.
- **One relay send outside a stop:**
  - per run: 1 stop read;
  - per ordinary row: the suppression read (+1 for a policy row, +1 for a reminder, +2 for a campaign row), 1 gate read, 1 anchor stamp, the send and 1 settle.
- **One inline send during a stop:** the recipient recheck, 1 gate read and 1 hold write. No call.

## Organisation and collaborator scope

The stop is account-wide by design. No organisation-scoped sender behaves differently: organisation invitations, the bulk import and billing notices all go through `attempt()` and are held like other mail. Collaborator notices are ordinary rows; the database test holds one and sends it after the stop.

New refusal:
- Staff "create operator": `sendOperatorSetupLink` calls `auth.api.requestPasswordReset`, so it should get the same refusal [read, not run]. The team route answers `setupLinkSent: false` (its existing handling reports an expected warning). "Resend setup link" answers with an error.

## Checks (all from the worktree, under the heavy lock)

| Check | Head | Result | Log |
|---|---|---|---|
| Pre-push copy (`W1-5a-gpt4-prepush.sh`, only the lock path changed): generate, cold tsc, eslint, prettier, archaeology, session links, whole jest | `19ab927f3` | all rc 0; jest 2188 of 2188 suites, 23699 of 23699 tests | `logs/W1-5a-gpt4/prepush2/` |
| Generate + cold tsc | `e47f858cd` | rc 0, rc 0 | `logs/W1-5a-gpt4/tsc-final.log` |
| Database tier, 20 files (see below) | `e47f858cd` | 18 of 18 suites, 185 of 185 tests | `logs/W1-5a-gpt4/db-final2.log` |
| `check-migrations.ts origin/dev`, against a throwaway Postgres 17 shadow | `19ab927f3` | ok, 46 migrations | — |
| squawk | `19ab927f3` | 0 issues | — |
| `generate-cron-reference --check` | `19ab927f3` | matches | — |

Notes on the checks:
- `e47f858cd` differs from `19ab927f3` only in one database test. That test failed on `19ab927f3`'s database run because another case's campaign was due first. It is fixed on `e47f858cd` and passes there.
- The database tier counted 18 suites for 20 file arguments. The two `migration-*.test.ts` files are probably not matched by the database tier's `*.db.test.ts` pattern. CI runs the whole database tier for this PR anyway.
- An earlier tsc run on `e47f858cd` failed only because another worktree had regenerated the shared client without `EmailSendingStop`. The generate-then-tsc rerun above is clean.
- The pre-push run regenerated the main checkout's Prisma client. I then ran `prisma generate` in `/home/user/familiarise_web` under the heavy lock to restore it (rc 0).

**Red runs:**
- Unit tests on the tests-only commit `d9e63b050`: 31 of 158 tests failed, each for the rule it pins (`logs/W1-5a-gpt4/red-unit.txt`).
- The fan-out render test failed on the previous `send-to-recipients.ts`: 2 events where 1 was expected (`logs/W1-5a-gpt4/red-render.txt`).
- **The database tier was not run red.** Its new cases import modules this fix adds, so on the pre-fix code they would only fail at import. The behaviours they pin are also pinned by the unit reds.

The 20 database files: `email-relay-quota`, `newsletter-campaign`, `notification-outbox`, `outbox-overtaken-attempts`, `outbox-status`, `email-outbox-anchor`, `messaging-retention`, `erasure-mail-footprint`, `erasure-late-writers`, `erasure-reprocess-owed-leg`, `erasure-sweep-one-connection`, `self-service-deletion`, `booking/reminder-moved-race`, `booking/class-session-notice-commit`, `booking/completion-notice-commit`, `baseline-accepted-enums`, `baseline-accepted-columns`, `migration-gates`, `migration-history-objects`, `sidecar-search-path`.

## Docs, skills and agents touched

- `docs/email/README.md`: state machine, credential refusal, campaign bullets (`UNCONFIRMED`, the stop, one report per run), section 3 item 5 rewritten for the stop, and a Deprecated entry for the marker hold.
- `docs/jobs/03-job-machinery-catalog.md`: the ops-chat line and the `drain-email-outbox` row.
- `docs/notifications/04-ecosystem-architecture.md`: the campaign flow.
- `.claude/skills/notifications/SKILL.md`: the stop rule, the `stopped:` expected prefix, and the one run report.
- `.claude/skills/growth/SKILL.md`: campaigns under the stop.
- `.claude/skills/billing-guardrails/references/resend.md`: what happens when Free runs out.
- Checked with no change needed:
  - `docs/jobs/01-cron-jobs-reference.md` (the generator check passes);
  - `.claude/agents/` (nothing names this behaviour).

## Needs decision

None new.

Process: the PR body PATCH carried the required `🤖 Generated with [Claude Code](https://claude.com/claude-code)` last line. GitHub's stored body ends with `_Generated by [Claude Code](https://claude.ai/code)_` again, as in earlier rounds. I did not retry.

## Not verified

- A real quota refusal or 429: the key is live, so every provider answer in the tests is a stub.
- Resend's monthly reset instant: undocumented.
- Whether Resend caches a 429 under the idempotency key.
- A worker takeover or a real timeout in production.
- The auth screens and the System health banner in a browser.
- How Sentry groups the events.
- The staff setup-link path during a stop: read, not run.

---

# CodeRabbit round on `e47f858cd` (19 December)

**New head:** `d79f911af`, pushed. `origin/dev` is still `c2d8ca36f`. 53 files against dev. All six threads are fixed and resolved through the CCR resolve route; no replies were posted.

## Correction to the report above

- **Migration order.** `20261219120000_email_sending_stop` sorts **after** #3604's `20261218230000_chat_channel`, so #3604 merges first. The PR body now says so.
- **Finding 5 follow-up.** The moderation sweep's `captureRetryError` already fed its run collector (`runFailures`, flushed once), so that follow-up was wrong. The real gap was `stage()` reporting each failed staging write; it is fixed this round.

## Thread verdicts and fixes

1. **`sending-stop.ts:216`, queue hold without a durable stop: legit.**
   - `recordSendingStop` is now one atomic `INSERT … ON CONFLICT ("provider") DO UPDATE … RETURNING`. It keeps the later deadline with its reason, always clears `trialUntil`, and returns the row it wrote, never a substitute. The returned row is parsed with zod.
   - The trial claim moved to its own column, `trialUntil`, which is a schema change inside the unmerged migration.
   - Database test: a rate-limit refusal that lands while a trial is in flight keeps the stop after the trial's success.
2. **`deliver.ts:608`, refusal not recorded before the credential retry; timeout then quota dropped the stop: legit.**
   - A stop-class refusal is recorded as it arrives (`recordRefusal`).
   - A rate limit is retried only when `Retry-After` is 3 s or less.
   - `settleFailedSend` handles stop-class refusals before the unconfirmed branch. A credential that may have been sent is recorded as `review:delivery_unconfirmed`, and the stop is still recorded.
   - If the gate closes before the retry and the first attempt timed out, the row stays unconfirmed, never "not sent".
3. **`sending-stop-policy.ts:27`, the endpoint admitted mail the send would drop: legit.** The one rule, now used by both the endpoint (`credentialMailBlocked`) and the send (`passCredentialGate`):

   > A sign-up code or reset link is refused exactly while the account's sending stop has more than 3 seconds left to run; otherwise it is sent: the send waits out up to 3 seconds and, past the deadline, sends whether or not another sender holds the trial (claiming it when free).

   - Pinned by a table test in `deliver.test.ts` that runs `credentialMailBlocked` and the real `attempt()` against each state: no stop, 1 s, 3 s, 4 s, 60 s, daily, monthly, elapsed with the trial free, elapsed with the trial held.
   - The real-instance auth test now pins a 30 s pause as refused (503) and a 2 s pause as admitted.
   - Trade-off: a credential send past the deadline is one more probe besides the trial.
4. **`retry-failed-emails.ts:1139`, campaign admission based on fetch size: legit.**
   - `relayLeftDueMail` makes one bounded read at the handoff: due rows that are not campaign or credential rows.
   - `drained` is removed.
   - Database test: a future row, a campaign row and a credential row do not hold the campaign; a due transactional row does.
5. **`retry-failed-emails.ts:944`, a batch kept the anchor of a definite refusal: legit.**
   - The batch path now clears the anchor this call wrote, whether the payload was unchanged or narrowed (`anchoredAt` from `batchRecipientRefusal`).
   - The single-row path already did this.
6. **`retry-failed-emails.ts:691`, no lease check right before the single-row call: legit.**
   - The lease is checked right before both provider calls.
   - When it is lost there, `undoUnsentAttempt` clears only the anchor this attempt wrote (`clearFirstAttempt`) and releases its trial (`releaseTrial`).

**Extra item: `stage()` reported each failed staging write.**
- `stage(..., { quiet: true })` no longer reports.
- `deliverUnreported` returns `stageFailed`.
- `deliver()` and `sendToRecipients` report it once, inside the call's single report (kind `stage_failed`).
- The large-action digest stages quietly and keeps its own once-per-run report.

## Checks on `d79f911af` (pre-push, then the database tier, in one lock hold)

- **Pre-push:** generate, tsc, eslint, prettier, archaeology guard and session links all rc 0. Whole jest: 2188 of 2188 suites, 23715 of 23715 tests (`logs/W1-5a-gpt4/prepush4/`).
- **Database tier:** 25 of 25 suites, 282 of 282 tests (`logs/W1-5a-gpt4/db-cr5-final.log`). The files are listed in `logs/W1-5a-gpt4/db-files.txt`: email, newsletter, `better-auth-uuid-ids`, all ten `erasure-*` suites, outbox, booking email-commit, `baseline-accepted-enums`/`baseline-accepted-columns` and `sidecar-search-path`.
- **`check-migrations.ts origin/dev`** against a throwaway shadow: ok, 46 migrations. **Squawk:** 0 issues. **Cron reference check:** matches.
- **Earlier run on `127ea5c1c`:** jest and the database tier passed there too. Only tsc failed: the fake upsert could not satisfy a generic signature. Fixed in `d79f911af` by parsing the rows with zod.
- **Red runs:**
  - Targeted jest on the tests-only commit `15615e9f7`: 30 of 114 failed (`logs/W1-5a-gpt4/red-cr5.txt`).
  - Deliver suite on that commit: 7 of 48 failed, including the 4 s and 60 s credential states, the two retry cases and the staging report (`logs/W1-5a-gpt4/red-cr5-deliver.txt`).
  - The new database cases were not run red.
- **Main checkout's Prisma client:** `prisma generate` in `/home/user/familiarise_web` was queued under the lock. Its result is not confirmed (see the hand-back report).

## Docs and skills touched this round

- `docs/email/README.md`: the credential retry table, the one-rule paragraph, the handoff rule, the atomic upsert, the `trialUntil` claim, lease and anchor undo, the batch anchor, and the staging report.
- `.claude/skills/notifications/SKILL.md` and `.claude/skills/growth/SKILL.md`.

## Not verified

- The exact Read Committed interleaving CodeRabbit described: it is not reproduced, because the record is now a single statement.
- A stop that starts after a credential request was answered still drops that message as `stopped:`. This is inherent: the send happens after the response so timing cannot reveal an account.
- The new database cases were not run red on the pre-fix code.

Process note: the PR body's last line was rewritten in transit to `_Generated by [Claude Code](https://claude.ai/code)_` again.
